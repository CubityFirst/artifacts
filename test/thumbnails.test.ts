import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
	type ArtifactRow,
	createArtifact,
	deleteUserData,
	previewUrl,
	purgeTrash,
	restoreFromTrash,
	setSharing,
	trashArtifact,
	updateArtifact,
} from "../src/server/artifacts.ts";
import { sessionCookieName } from "../src/server/auth.ts";
import { randomId, sha256Hex } from "../src/server/crypto.ts";
import { ensureSchema } from "../src/server/db.ts";
import worker from "../src/server/index.ts";
import {
	backfillThumbnails,
	type Capture,
	CaptureUnavailable,
	captureThumbnail,
	MAX_FAILURES,
	pdfPage,
	scheduleThumbnail,
	thumbnailUrl,
	wantsCapture,
} from "../src/server/thumbnails.ts";

const DAY = 24 * 60 * 60 * 1000;
/** Tests run with THUMBNAILS off (vite.config.ts); the ones exercising the cron turn it on. */
const thumbsOn: Env = { ...env, THUMBNAILS: "on" };
const HOUR = 60 * 60 * 1000;

beforeAll(() => ensureSchema(env.DB));

async function newUser() {
	const id = randomId(12);
	const now = Date.now();
	await env.DB.prepare(`INSERT INTO users (id, sub, email, name, roles, created_at, last_login_at) VALUES (?, ?, ?, ?, '[]', ?, ?)`)
		.bind(id, `sub-${id}`, `${id}@example.test`, `User ${id}`, now, now)
		.run();
	const cookie = randomId(32);
	await env.DB.prepare(`INSERT INTO sessions (id_hash, user_id, claims, created_at, expires_at) VALUES (?, ?, '{}', ?, ?)`)
		.bind(await sha256Hex(cookie), id, now, now + DAY)
		.run();
	return { id, cookie };
}

function publish(userId: string, extra: Partial<Parameters<typeof createArtifact>[2]> = {}) {
	return createArtifact(env, userId, { title: "Page", files: [{ path: "index.html", content: "<h1>hi</h1>" }], ...extra });
}

async function row(id: string) {
	return (await env.DB.prepare(`SELECT * FROM artifacts WHERE id = ?`).bind(id).first<ArtifactRow>())!;
}

async function keys(id: string) {
	return (await env.FILES.list({ prefix: `a/${id}/` })).objects.map((o) => o.key);
}

/** The artifact's screenshot objects in R2. */
async function thumbs(id: string) {
	return (await keys(id)).filter((k) => k.startsWith(`a/${id}/thumb/`));
}

/** A minimal WebP header plus a marker, so tests can tell pictures apart. */
function webp(marker = "x"): Uint8Array {
	return new TextEncoder().encode(`RIFF\0\0\0\0WEBPVP8 ${marker}`);
}

/** A fake Browser Rendering that records what it was asked to photograph. */
function fakeCapture(result: () => Uint8Array | Promise<Uint8Array> = () => webp()) {
	const calls: { id: string; version: number }[] = [];
	const capture: Capture = async (_env, art, version) => {
		calls.push({ id: art.id, version });
		return result();
	};
	return { capture, calls };
}

async function call(request: Request) {
	const ctx = createExecutionContext();
	const res = await worker.fetch(request as Parameters<typeof worker.fetch>[0], env, ctx);
	await waitOnExecutionContext(ctx);
	return res;
}

function dashboard(cookie: string | null, path: string) {
	return call(
		new Request(`${env.APP_ORIGIN}/api${path}`, {
			headers: cookie ? { cookie: `${sessionCookieName(env)}=${cookie}` } : {},
		}),
	);
}

describe("capturing", () => {
	it("stores a picture of the current version under the artifact's prefix", async () => {
		const user = await newUser();
		const art = await publish(user.id);
		const { capture, calls } = fakeCapture();

		expect(await captureThumbnail(env, art.id, capture)).toBe("stored");
		expect(calls).toEqual([{ id: art.id, version: 1 }]);
		const after = await row(art.id);
		expect(after.thumb_version).toBe(1);
		expect(after.thumb_lease).toBeNull();
		expect(after.thumb_key).toMatch(new RegExp(`^a/${art.id}/thumb/1-\\d+\\.webp$`));
		expect(await thumbs(art.id)).toEqual([after.thumb_key]);
		const obj = await env.FILES.get(after.thumb_key!);
		expect(obj?.httpMetadata?.contentType).toBe("image/webp");

		// Done: nothing more to capture until the next version.
		expect(wantsCapture(after)).toBe(false);
		expect(await captureThumbnail(env, art.id, capture)).toBe("skipped");
		expect(calls).toHaveLength(1);
	});

	it("doesn't count toward the storage limit", async () => {
		const user = await newUser();
		const art = await publish(user.id);
		const before = (await row(art.id)).stored_bytes;
		await captureThumbnail(env, art.id, fakeCapture(() => webp("a".repeat(5000))).capture);
		expect((await row(art.id)).stored_bytes).toBe(before);
	});

	it("only photographs kinds that need it; images use their own file", async () => {
		const user = await newUser();
		const png = await publish(user.id, { files: [{ path: "a.png", content: "AAAA", encoding: "base64" }] });
		const md = await publish(user.id, { files: [{ path: "README.md", content: "# hi" }] });
		const { capture, calls } = fakeCapture();
		expect(await captureThumbnail(env, png.id, capture)).toBe("skipped");
		expect(await captureThumbnail(env, md.id, capture)).toBe("stored");
		expect(calls.map((c) => c.id)).toEqual([md.id]);
		expect(thumbnailUrl(await row(png.id))).toBeNull();
	});

	it("replaces the picture when a new version is published, and removes the old one", async () => {
		const user = await newUser();
		const art = await publish(user.id);
		await captureThumbnail(env, art.id, fakeCapture().capture);
		const v2 = await updateArtifact(env, user.id, art.id, { files: [{ path: "index.html", content: "<h1>two</h1>" }] });
		expect(wantsCapture(v2)).toBe(true);
		// Until the new one exists, the previous picture stands in.
		expect(thumbnailUrl(v2)).toBe(`/api/artifacts/${art.id}/thumbnail?v=1`);

		expect(await captureThumbnail(env, art.id, fakeCapture(() => webp("two")).capture)).toBe("stored");
		const after = await row(art.id);
		expect(after.thumb_version).toBe(2);
		expect(after.thumb_key).toContain("/thumb/2-");
		expect(await thumbs(art.id)).toEqual([after.thumb_key]);
	});

	it("drops a picture that went stale while it was being taken, and captures the new version instead", async () => {
		const user = await newUser();
		const art = await publish(user.id);
		// A new version lands while the browser is still busy with version 1. Its own on-publish capture finds the
		// artifact held and does nothing, so this capture has to pick it up.
		let first = true;
		const { capture, calls } = fakeCapture(async () => {
			if (first) {
				first = false;
				const v2 = await updateArtifact(env, user.id, art.id, { files: [{ path: "index.html", content: "<p>newer</p>" }] });
				expect(await captureThumbnail(env, v2.id, fakeCapture().capture)).toBe("skipped");
			}
			return webp();
		});
		expect(await captureThumbnail(env, art.id, capture)).toBe("stored");
		expect(calls.map((c) => c.version)).toEqual([1, 2]);
		const after = await row(art.id);
		expect(after.thumb_version).toBe(2);
		expect(after.thumb_lease).toBeNull();
		expect(await thumbs(art.id)).toEqual([after.thumb_key]);
	});

	it("tries the newer version only once, so a busy artifact can't keep a capture looping", async () => {
		const user = await newUser();
		const art = await publish(user.id);
		let n = 0;
		const { capture, calls } = fakeCapture(async () => {
			await updateArtifact(env, user.id, art.id, { files: [{ path: "index.html", content: `<p>${++n}</p>` }] });
			return webp();
		});
		expect(await captureThumbnail(env, art.id, capture)).toBe("skipped");
		expect(calls).toHaveLength(2);
		const after = await row(art.id);
		expect(after.thumb_version).toBeNull();
		expect(after.thumb_lease).toBeNull();
		expect(await thumbs(art.id)).toEqual([]);
		expect(wantsCapture(after)).toBe(true);
	});

	it("drops a picture when sharing changed during the capture (it may show an error page)", async () => {
		const user = await newUser();
		const art = await publish(user.id);
		const { capture, calls } = fakeCapture(async () => {
			if (calls.length === 1) await setSharing(env, user.id, art.id, { visibility: "link" });
			return webp(`call ${calls.length}`);
		});
		// The first picture is thrown away; the retry, taken with the new sharing, is kept.
		expect(await captureThumbnail(env, art.id, capture)).toBe("stored");
		expect(calls).toHaveLength(2);
		const after = await row(art.id);
		expect(await thumbs(art.id)).toEqual([after.thumb_key]);
		expect(await (await env.FILES.get(after.thumb_key!))!.text()).toContain("call 2");
	});

	it("puts a capture back, without blaming the artifact, when the request's time runs out", async () => {
		const user = await newUser();
		const art = await publish(user.id);
		const slow = fakeCapture(() => new Promise<Uint8Array>(() => {}));
		// Not enough time left to start at all.
		expect(await captureThumbnail(env, art.id, slow.capture, Date.now(), 1, Date.now() + 1000)).toBe("skipped");
		expect(slow.calls).toHaveLength(0);
		// Starts, then the budget runs out mid-capture.
		expect(await captureThumbnail(env, art.id, slow.capture, Date.now(), 1, Date.now() + 8_100)).toBe("skipped");
		expect(slow.calls).toHaveLength(1);
		const after = await row(art.id);
		expect(after.thumb_failures).toBe(0);
		expect(after.thumb_lease).toBeNull();
		expect(wantsCapture(after)).toBe(true);
	}, 15_000);

	it("gives a capture its full lease even late in a long batch", async () => {
		const user = await newUser();
		const art = await publish(user.id);
		const batchStart = Date.now() - 10 * 60 * 1000;
		let lease = 0;
		await captureThumbnail(
			env,
			art.id,
			fakeCapture(async () => {
				lease = (await row(art.id)).thumb_lease!;
				return webp();
			}).capture,
			batchStart,
		);
		expect(lease).toBeGreaterThan(Date.now() + 60_000);
	});

	it("doesn't delete or overwrite the work of a capture that took over an expired lease", async () => {
		const user = await newUser();
		const art = await publish(user.id);
		const { capture } = fakeCapture(async () => {
			// This capture is slow: its lease runs out, and another one takes over and finishes.
			await env.DB.prepare(`UPDATE artifacts SET thumb_lease = 1 WHERE id = ?`).bind(art.id).run();
			expect(await captureThumbnail(env, art.id, fakeCapture(() => webp("second")).capture)).toBe("stored");
			return webp("first");
		});
		expect(await captureThumbnail(env, art.id, capture)).toBe("skipped");
		const after = await row(art.id);
		expect(after.thumb_version).toBe(1);
		// Only the second capture's picture is left, untouched by the late one.
		expect(await thumbs(art.id)).toEqual([after.thumb_key]);
		expect(await (await env.FILES.get(after.thumb_key!))!.text()).toContain("second");
	});

	it("lets only one capture work on an artifact at a time", async () => {
		const user = await newUser();
		const art = await publish(user.id);
		let inner: Promise<unknown> | undefined;
		const { capture } = fakeCapture(async () => {
			inner = captureThumbnail(env, art.id, fakeCapture().capture);
			expect(await inner).toBe("skipped");
			return webp();
		});
		expect(await captureThumbnail(env, art.id, capture)).toBe("stored");
		expect(inner).toBeDefined();
	});

	it("refuses anything that isn't a WebP, and gives up on a version after repeated failures", async () => {
		const user = await newUser();
		const art = await publish(user.id);
		const bad = fakeCapture(() => new TextEncoder().encode(`{"error":"nope"}`));
		let now = Date.now();
		expect(await captureThumbnail(env, art.id, bad.capture, now)).toBe("failed");
		let after = await row(art.id);
		expect(after.thumb_failures).toBe(1);
		expect(after.thumb_lease).toBeNull();
		expect(await thumbs(art.id)).toEqual([]);

		// Not retried straight away, then retried after the back-off, up to MAX_FAILURES.
		expect(await captureThumbnail(env, art.id, bad.capture, now + 60_000)).toBe("skipped");
		for (let i = 1; i < MAX_FAILURES; i++) {
			now += HOUR + 1;
			await env.DB.prepare(`UPDATE artifacts SET thumb_failed_at = ? WHERE id = ?`).bind(now - HOUR - 1, art.id).run();
			expect(await captureThumbnail(env, art.id, bad.capture, now)).toBe("failed");
		}
		after = await row(art.id);
		expect(after.thumb_failures).toBe(MAX_FAILURES);
		await env.DB.prepare(`UPDATE artifacts SET thumb_failed_at = 0 WHERE id = ?`).bind(art.id).run();
		expect(await captureThumbnail(env, art.id, bad.capture)).toBe("skipped");
		expect(wantsCapture(await row(art.id))).toBe(false);

		// A new version starts over.
		const v2 = await updateArtifact(env, user.id, art.id, { files: [{ path: "index.html", content: "<p>fixed</p>" }] });
		expect(wantsCapture(v2)).toBe(true);
		expect(await captureThumbnail(env, art.id, fakeCapture().capture)).toBe("stored");
		expect((await row(art.id)).thumb_failures).toBe(0);
	});

	it("shows no picture once the current version's capture has given up", async () => {
		const user = await newUser();
		const art = await publish(user.id);
		await captureThumbnail(env, art.id, fakeCapture().capture);
		const v2 = await updateArtifact(env, user.id, art.id, { files: [{ path: "index.html", content: "<p>2</p>" }] });
		await env.DB.prepare(`UPDATE artifacts SET thumb_failed_version = 2, thumb_failures = ? WHERE id = ?`)
			.bind(MAX_FAILURES, v2.id)
			.run();
		expect(thumbnailUrl(await row(art.id))).toBeNull();
	});

	it("treats Browser Rendering being busy as 'later', not as the artifact's failure", async () => {
		const user = await newUser();
		const art = await publish(user.id);
		const busy = fakeCapture(() => {
			throw new CaptureUnavailable("429");
		});
		await expect(captureThumbnail(env, art.id, busy.capture)).rejects.toBeInstanceOf(CaptureUnavailable);
		const after = await row(art.id);
		expect(after.thumb_failures).toBe(0);
		// Left alone for a while, then wanted again.
		expect(wantsCapture(after)).toBe(false);
		expect(wantsCapture(after, after.thumb_lease!)).toBe(true);
	});
});

describe("backfill", () => {
	it("captures artifacts that have no picture, newest first, and stops when Browser Rendering is busy", async () => {
		const user = await newUser();
		const old = await publish(user.id, { title: "old" });
		const newer = await publish(user.id, { title: "newer" });
		const now = Date.now() + 10_000;
		await env.DB.prepare(`UPDATE artifacts SET updated_at = ? WHERE id = ?`).bind(now, newer.id).run();
		await env.DB.prepare(`UPDATE artifacts SET updated_at = ? WHERE id = ?`).bind(now - 1, old.id).run();

		let n = 0;
		const { capture, calls } = fakeCapture(() => {
			if (++n > 1) throw new CaptureUnavailable("429");
			return webp();
		});
		const res = await backfillThumbnails(thumbsOn, { capture, limit: 2, now });
		expect(res).toEqual({ stored: 1, failed: 0, postponed: true });
		expect(calls.map((c) => c.id)).toEqual([newer.id, old.id]);
		expect((await row(newer.id)).thumb_version).toBe(1);
		expect((await row(old.id)).thumb_version).toBeNull();

		const rest = await backfillThumbnails(thumbsOn, { capture: fakeCapture().capture, limit: 200, now: now + HOUR });
		expect(rest.postponed).toBe(false);
		expect((await row(old.id)).thumb_version).toBe(1);
	});

	it("skips trashed artifacts", async () => {
		const user = await newUser();
		const art = await publish(user.id);
		await trashArtifact(env, user.id, art.id);
		expect(await captureThumbnail(env, art.id, fakeCapture().capture)).toBe("skipped");
		expect(wantsCapture(await row(art.id))).toBe(false);
	});

	it("does nothing on publish when thumbnails are off (local dev, tests)", async () => {
		const user = await newUser();
		const art = await publish(user.id);
		const { capture, calls } = fakeCapture();
		const ctx = createExecutionContext();
		scheduleThumbnail({ ...env, THUMBNAILS: "off" }, ctx, art, capture);
		await waitOnExecutionContext(ctx);
		expect(calls).toHaveLength(0);

		const on = createExecutionContext();
		scheduleThumbnail({ ...env, THUMBNAILS: "on" }, on, art, capture);
		await waitOnExecutionContext(on);
		expect(calls).toHaveLength(1);
		expect((await row(art.id)).thumb_version).toBe(1);
	});
});

describe("deleting", () => {
	it("removes pictures with the artifact: trash purge and user deletion", async () => {
		const user = await newUser();
		const a = await publish(user.id);
		const b = await publish(user.id);
		await captureThumbnail(env, a.id, fakeCapture().capture);
		await captureThumbnail(env, b.id, fakeCapture().capture);
		expect(await thumbs(a.id)).toHaveLength(1);

		await trashArtifact(env, user.id, a.id);
		await purgeTrash(env, { userId: user.id });
		expect(await keys(a.id)).toEqual([]);

		await deleteUserData(env, user.id);
		expect(await keys(b.id)).toEqual([]);
	});

	it("leaves nothing behind when a user is deleted while a capture is running", async () => {
		const user = await newUser();
		const art = await publish(user.id);
		const { capture } = fakeCapture(async () => {
			await deleteUserData(env, user.id);
			return webp();
		});
		expect(await captureThumbnail(env, art.id, capture)).toBe("skipped");
		expect(await keys(art.id)).toEqual([]);
	});

	it("keeps the picture through trash and restore", async () => {
		const user = await newUser();
		const art = await publish(user.id);
		await captureThumbnail(env, art.id, fakeCapture().capture);
		await trashArtifact(env, user.id, art.id);
		const back = await restoreFromTrash(env, user.id, art.id);
		expect(thumbnailUrl(back)).toBe(`/api/artifacts/${art.id}/thumbnail?v=1`);
	});
});

describe("serving", () => {
	it("serves the picture to its owner only, from the dashboard origin", async () => {
		const owner = await newUser();
		const other = await newUser();
		const art = await publish(owner.id);
		await captureThumbnail(env, art.id, fakeCapture(() => webp("mine")).capture);
		const path = `/artifacts/${art.id}/thumbnail?v=1`;

		const res = await dashboard(owner.cookie, path);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("image/webp");
		// Revalidated every time, so a private picture doesn't outlive sign-out in the browser cache.
		expect(res.headers.get("cache-control")).toBe("private, no-cache");
		// The same-site content origin can't embed it.
		expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
		expect(new TextDecoder().decode(await res.arrayBuffer())).toContain("mine");
		const etag = res.headers.get("etag")!;
		const again = await call(
			new Request(`${env.APP_ORIGIN}/api${path}`, {
				headers: { cookie: `${sessionCookieName(env)}=${owner.cookie}`, "if-none-match": etag },
			}),
		);
		expect(again.status).toBe(304);

		expect((await dashboard(other.cookie, path)).status).toBe(404);
		expect((await dashboard(null, path)).status).toBe(401);
		// Not on the content origin at all.
		const content = await call(new Request(`${env.CONTENT_ORIGIN}/api${path}`));
		expect(content.headers.get("content-type")).not.toBe("image/webp");

		// A stale ?v= still gets the current picture.
		expect((await dashboard(owner.cookie, `/artifacts/${art.id}/thumbnail?v=0`)).status).toBe(200);

		// Trashed: gone.
		await trashArtifact(env, owner.id, art.id);
		expect((await dashboard(owner.cookie, path)).status).toBe(404);
	});

	it("serves no picture once the artifact became a kind without one", async () => {
		const user = await newUser();
		const art = await publish(user.id);
		await captureThumbnail(env, art.id, fakeCapture().capture);
		await updateArtifact(env, user.id, art.id, {
			replace_all: true,
			files: [{ path: "a.png", content: "AAAA", encoding: "base64" }],
		});
		expect(thumbnailUrl(await row(art.id))).toBeNull();
		expect((await dashboard(user.cookie, `/artifacts/${art.id}/thumbnail?v=1`)).status).toBe(404);
	});

	it("404s while there is no picture", async () => {
		const user = await newUser();
		const art = await publish(user.id);
		expect((await dashboard(user.cookie, `/artifacts/${art.id}/thumbnail`)).status).toBe(404);
	});

	it("lists thumbnail URLs and whether thumbnails are on", async () => {
		const user = await newUser();
		const shot = await publish(user.id, { title: "with picture" });
		const none = await publish(user.id, { title: "without" });
		await captureThumbnail(env, shot.id, fakeCapture().capture);
		const res = await dashboard(user.cookie, "/artifacts");
		const body = (await res.json()) as { thumbnails: boolean; items: { id: string; thumbnail_url: string | null }[] };
		expect(body.thumbnails).toBe(false);
		const byId = new Map(body.items.map((i) => [i.id, i.thumbnail_url]));
		expect(byId.get(shot.id)).toBe(`/api/artifacts/${shot.id}/thumbnail?v=1`);
		expect(byId.get(none.id)).toBeNull();
	});
});

describe("PDF page", () => {
	it("is served on the content origin for a PDF entry, and only there", async () => {
		const user = await newUser();
		const pdf = await publish(user.id, { files: [{ path: "docs/report.pdf", content: "JVBERi0xLjQK", encoding: "base64" }] });
		const page = await previewUrl(env, pdf);
		const res = await call(new Request(`${page}?thumbnail=pdf`, { headers: { "sec-fetch-dest": "document" } }));
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("text/html");
		const html = await res.text();
		expect(html).toContain("pdfjs-dist@");
		// The PDF is fetched relative to the page, through the same signed URL.
		expect(html).toContain(`"pdf":"docs/report.pdf?raw=1"`);

		// Anything else opened that way is just itself.
		const site = await publish(user.id);
		const other = await call(new Request(`${await previewUrl(env, site)}?thumbnail=pdf`, { headers: { "sec-fetch-dest": "document" } }));
		expect(await other.text()).toContain("<h1>hi</h1>");
	});

	it("pins pdf.js by hash and can't be broken out of by the URL", () => {
		const html = pdfPage(`https://content.example/t/abc/?raw=1&x=</script><script>alert(1)</script>`);
		expect(html).not.toContain("</script><script>alert");
		expect(html).toContain("sha384-");
		expect(html).toContain("isEvalSupported: false");
	});
});
