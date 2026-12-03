import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { ADMIN_SESSION_MAX_AGE_MS } from "../src/server/api.ts";
import {
	type ArtifactRow,
	assertFetchableUrl,
	createArtifact,
	editArtifactFile,
	previewUrl,
	setSharing,
	updateArtifact,
} from "../src/server/artifacts.ts";
import { safeReturnTo, sessionCookieName } from "../src/server/auth.ts";
import { randomId, sha256Hex, signToken } from "../src/server/crypto.ts";
import { ensureSchema, REVOKE_PASSWORD_LINKS, STORED_BYTES_BACKFILL } from "../src/server/db.ts";
import worker from "../src/server/index.ts";
import { createToken, tokenExpiry } from "../src/server/tokens.ts";

const DAY = 24 * 60 * 60 * 1000;

beforeAll(() => ensureSchema(env.DB));

async function newUser(roles: string[] = [], sessionAgeMs = 0) {
	const id = randomId(12);
	const now = Date.now();
	await env.DB.prepare(`INSERT INTO users (id, sub, email, name, roles, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
		.bind(id, `sub-${id}`, `${id}@example.test`, `User ${id}`, JSON.stringify(roles), now, now)
		.run();
	const cookie = randomId(32);
	await env.DB.prepare(`INSERT INTO sessions (id_hash, user_id, claims, created_at, expires_at) VALUES (?, ?, '{}', ?, ?)`)
		.bind(await sha256Hex(cookie), id, now - sessionAgeMs, now + DAY)
		.run();
	return { id, cookie };
}

async function call(request: Request) {
	const ctx = createExecutionContext();
	const res = await worker.fetch(request as Parameters<typeof worker.fetch>[0], env, ctx);
	await waitOnExecutionContext(ctx);
	return res;
}

const app = (path: string, init?: RequestInit) => call(new Request(`${env.APP_ORIGIN}${path}`, { redirect: "manual", ...init }));
const content = (path: string, init?: RequestInit) => call(new Request(`${env.CONTENT_ORIGIN}${path}`, { redirect: "manual", ...init }));
const session = (cookie: string, name = sessionCookieName(env)) => ({ cookie: `${name}=${cookie}` });

const row = (id: string) => env.DB.prepare(`SELECT * FROM artifacts WHERE id = ?`).bind(id).first<ArtifactRow>();
const blobCount = async (artifactId: string) => (await env.FILES.list({ prefix: `a/${artifactId}/` })).objects.length;

/** The same bindings with a different storage limit. */
const withLimit = (gb: string): Env => Object.assign(Object.create(env), { STORAGE_LIMIT_GB: gb }) as Env;

describe("where sign-in may send the browser", () => {
	it("keeps paths on the dashboard", () => {
		expect(safeReturnTo(env, "/a/abc?version=2#files")).toBe("/a/abc?version=2#files");
		expect(safeReturnTo(env, "/")).toBe("/");
	});

	it("falls back to / for anything a browser would take off-site", () => {
		const TAB = String.fromCharCode(9);
		const NEWLINE = String.fromCharCode(10);
		const BACKSLASH = String.fromCharCode(92);
		for (const value of [
			`/${TAB}/evil.example/x`,
			`/${NEWLINE}/evil.example/x`,
			"//evil.example/x",
			"/.//evil.example/x", // normalises to a path starting with "//"
			`/${BACKSLASH}evil.example/x`,
			`/${BACKSLASH}${BACKSLASH}evil.example`,
			"https://evil.example/",
			"evil.example",
			"",
			undefined,
			null,
		]) {
			expect(safeReturnTo(env, value), JSON.stringify(value)).toBe("/");
		}
	});
});

describe("sign-in errors", () => {
	it("passes on the provider's error code, never its free text", async () => {
		const res = await app("/auth/callback?error=access_denied&error_description=Call+this+number+now");
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toBe("/?auth_error=access_denied");
	});

	it("replaces anything that isn't a plain code", async () => {
		const res = await app(`/auth/callback?error=${encodeURIComponent("Your account is locked, visit evil.example")}`);
		expect(res.headers.get("location")).toBe("/?auth_error=failed");
	});
});

describe("dashboard session", () => {
	it("reads the session only from the __Host- cookie", async () => {
		const user = await newUser();
		expect(sessionCookieName(env)).toBe("__Host-art_session");
		expect((await app("/api/me", { headers: session(user.cookie) })).status).toBe(200);
		// The old name could be planted by any other subdomain of the site; it must not sign anyone in.
		expect((await app("/api/me", { headers: session(user.cookie, "art_session") })).status).toBe(401);
	});

	it("refuses a sign-out that doesn't come from the dashboard", async () => {
		const user = await newUser();
		const foreign = await app("/auth/logout", {
			method: "POST",
			headers: { ...session(user.cookie), origin: env.CONTENT_ORIGIN },
		});
		expect(foreign.status).toBe(403);
		expect((await app("/auth/logout", { method: "POST", headers: session(user.cookie) })).status).toBe(403);
		expect((await app("/api/me", { headers: session(user.cookie) })).status).toBe(200);

		const own = await app("/auth/logout", { method: "POST", headers: { ...session(user.cookie), origin: env.APP_ORIGIN } });
		expect(own.status).toBe(200);
		expect((await app("/api/me", { headers: session(user.cookie) })).status).toBe(401);
	});

	it("needs a recent sign-in for admin routes", async () => {
		const fresh = await newUser(["admin"]);
		expect((await app("/api/admin/users", { headers: session(fresh.cookie) })).status).toBe(200);

		const stale = await newUser(["admin"], ADMIN_SESSION_MAX_AGE_MS + 60_000);
		const res = await app("/api/admin/users", { headers: session(stale.cookie) });
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ code: "stale_session" });
		// The rest of the dashboard still works on the older session.
		expect((await app("/api/me", { headers: session(stale.cookie) })).status).toBe(200);
	});
});

describe("response headers", () => {
	it("forbids framing the dashboard and sets a content policy", async () => {
		const res = await app("/api/me");
		expect(res.headers.get("x-frame-options")).toBe("DENY");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		expect(res.headers.get("strict-transport-security")).toContain("max-age=");
		const csp = res.headers.get("content-security-policy")!;
		expect(csp).toContain("frame-ancestors 'none'");
		expect(csp).toContain("script-src 'self'");
		expect(csp).toContain(`frame-src ${env.CONTENT_ORIGIN}`);
	});

	it("lets any origin read an artifact's files, and marks content pages", async () => {
		const user = await newUser();
		const art = await createArtifact(env, user.id, {
			files: [
				{ path: "index.html", content: "<img src=pixel.png>" },
				{ path: "pixel.png", content: "iVBORw0KGgo=", encoding: "base64" },
			],
			visibility: "link",
		});
		const image = await content(`/${art.slug}/pixel.png`);
		expect(image.status).toBe(200);
		expect(image.headers.get("access-control-allow-origin")).toBe("*");
		expect(image.headers.get("strict-transport-security")).toContain("max-age=");

		const missing = await content("/nosuchslug12/");
		expect(missing.status).toBe(404);
		expect(missing.headers.get("x-content-type-options")).toBe("nosniff");
		expect(missing.headers.get("referrer-policy")).toBe("no-referrer");
	});
});

describe("access tokens", () => {
	const me = (token: string) => app("/v1/me", { headers: { authorization: `Bearer ${token}` } });

	it("stop working once expired", async () => {
		const user = await newUser();
		const live = await createToken(env, user.id, "live", Date.now() + DAY);
		const forever = await createToken(env, user.id, "forever", null);
		const dead = await createToken(env, user.id, "dead", Date.now() - 1000);
		expect((await me(live.token)).status).toBe(200);
		expect((await me(forever.token)).status).toBe(200);
		expect((await me(dead.token)).status).toBe(401);
	});

	it("default to 90 days from the dashboard API, with an explicit opt-out", async () => {
		const user = await newUser();
		const post = (body: unknown) =>
			app("/api/tokens", {
				method: "POST",
				headers: { ...session(user.cookie), origin: env.APP_ORIGIN, "content-type": "application/json" },
				body: JSON.stringify(body),
			});
		const byDefault = (await (await post({ name: "a" })).json()) as { item: { expires_at: number | null } };
		expect(byDefault.item.expires_at).toBeGreaterThan(Date.now() + 89 * DAY);
		expect(byDefault.item.expires_at).toBeLessThan(Date.now() + 91 * DAY);
		const never = (await (await post({ name: "b", expires_in_days: null })).json()) as { item: { expires_at: number | null } };
		expect(never.item.expires_at).toBeNull();
		expect((await post({ name: "c", expires_in_days: 0 })).status).toBe(400);
	});

	it("validates the requested lifetime", () => {
		expect(tokenExpiry(30, 0)).toBe(30 * DAY);
		expect(tokenExpiry(null)).toBeNull();
		for (const bad of [0, -1, 1.5, 100_000, Number.NaN]) expect(() => tokenExpiry(bad)).toThrow();
	});
});

describe("fetching a file by URL", () => {
	it("accepts public http(s) addresses", () => {
		expect(assertFetchableUrl(env, "https://example.com/big.mp4", "big.mp4").href).toBe("https://example.com/big.mp4");
		expect(assertFetchableUrl(env, "http://cdn.example.org/a.png", "a.png").hostname).toBe("cdn.example.org");
	});

	it("refuses addresses that aren't plainly public, and its own hosts", () => {
		for (const url of [
			"http://127.0.0.1/",
			"http://2130706433/", // 127.0.0.1 as one number
			"http://0x7f.0.0.1/",
			"http://10.0.0.5/secret",
			"http://169.254.169.254/latest/meta-data/",
			"http://[::1]/",
			"http://[fd00::1]/",
			"http://localhost/",
			"http://intranet/",
			"http://printer.local/",
			"http://db.internal/",
			"https://example.com:8443/",
			"https://user:pass@example.com/",
			"ftp://example.com/file",
			"file:///etc/passwd",
			"not a url",
			`${env.APP_ORIGIN}/api/me`,
			`${env.CONTENT_ORIGIN}/x/`,
			`${env.OIDC_ISSUER}/.well-known/openid-configuration`,
		]) {
			expect(() => assertFetchableUrl(env, url, "f"), url).toThrow();
		}
	});
});

describe("password-protected links", () => {
	const PASSWORD = "open sesame 42";
	const unlock = (slug: string, password = PASSWORD) =>
		content(`/${slug}/`, { method: "POST", body: new URLSearchParams({ password }) });

	it("require at least 8 characters", async () => {
		const user = await newUser();
		const files = [{ path: "index.html", content: "secret" }];
		await expect(createArtifact(env, user.id, { files, visibility: "password", password: "short12" })).rejects.toThrow(/at least 8/);
		await expect(createArtifact(env, user.id, { files, visibility: "password" })).rejects.toThrow(/required/);
		const art = await createArtifact(env, user.id, { files, visibility: "password", password: PASSWORD });
		await expect(setSharing(env, user.id, art.id, { password: "1234567" })).rejects.toThrow(/at least 8/);
		// A rejected publish leaves nothing behind.
		expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM artifacts WHERE user_id = ?`).bind(user.id).first<{ n: number }>())!.n).toBe(1);
	});

	it("don't show the artifact's title before the password is entered", async () => {
		const user = await newUser();
		const art = await createArtifact(env, user.id, {
			title: "Q3 layoffs plan",
			files: [{ path: "index.html", content: "secret" }],
			visibility: "password",
			password: PASSWORD,
		});
		for (const res of [await content(`/${art.slug}/`), await unlock(art.slug, "wrong password")]) {
			const html = await res.text();
			expect(html).toContain('name="password"');
			expect(html).not.toContain("Q3 layoffs plan");
		}
	});

	it("end an unlocked link when the share expires, even if the expiry was set afterwards", async () => {
		const user = await newUser();
		const art = await createArtifact(env, user.id, {
			files: [{ path: "index.html", content: "secret" }],
			visibility: "password",
			password: PASSWORD,
		});
		const unlocked = new URL((await unlock(art.slug)).headers.get("location")!).pathname;
		expect((await content(unlocked)).status).toBe(200);

		// The owner sets an expiry, and it passes.
		await env.DB.prepare(`UPDATE artifacts SET expires_at = ? WHERE id = ?`).bind(Date.now() - 1000, art.id).run();
		expect((await content(unlocked)).status).toBe(410);
		// The owner's own preview is not a share and keeps working.
		const preview = new URL(await previewUrl(env, (await row(art.id))!)).pathname;
		expect((await content(preview)).status).toBe(200);
	});
});

describe("storage metering", () => {
	const text = (n: number, ch = "a") => ch.repeat(n);

	it("counts each distinct file once across versions", async () => {
		const user = await newUser();
		let art = await createArtifact(env, user.id, { files: [{ path: "a.txt", content: text(1000) }] });
		expect(art.stored_bytes).toBe(1000);

		// The same bytes under another name add nothing; new bytes add their size.
		art = await updateArtifact(env, user.id, art.id, { files: [{ path: "copy.txt", content: text(1000) }] });
		expect(art.stored_bytes).toBe(1000);
		art = await updateArtifact(env, user.id, art.id, { files: [{ path: "b.txt", content: `START${text(495, "b")}` }] });
		expect(art.stored_bytes).toBe(1500);
		// An edit keeps the old version's file and adds the new one.
		art = await editArtifactFile(env, user.id, art.id, "b.txt", [{ old_str: "START", new_str: "END" }], {});
		expect(art.stored_bytes).toBe(1500 + 498);
		expect(await blobCount(art.id)).toBe(3);

		// The migration's backfill arrives at the same number from the file table alone.
		await env.DB.prepare(`UPDATE artifacts SET stored_bytes = 0 WHERE id = ?`).bind(art.id).run();
		await env.DB.prepare(STORED_BYTES_BACKFILL).run();
		expect((await row(art.id))!.stored_bytes).toBe(1500 + 498);
	});

	it("removes the files of a version that fails, and leaves the count alone", async () => {
		const user = await newUser();
		const art = await createArtifact(env, user.id, { files: [{ path: "a.txt", content: text(1000) }] });
		await expect(
			updateArtifact(env, user.id, art.id, {
				files: [
					{ path: "new.txt", content: text(700, "n") },
					{ path: "same.txt", content: text(1000) },
				],
				delete_paths: ["no-such-file.txt"],
			}),
		).rejects.toThrow(/no such file/);
		expect(await blobCount(art.id)).toBe(1);
		expect((await row(art.id))!.stored_bytes).toBe(1000);
		expect((await row(art.id))!.current_version).toBe(1);

		// A failed first publish leaves no files at all.
		const before = (await env.FILES.list({ prefix: "a/" })).objects.length;
		await expect(
			createArtifact(env, user.id, { files: [{ path: "a.txt", content: text(300, "z") }], entry: "missing.html" }),
		).rejects.toThrow(/not one of the artifact's files/);
		expect((await env.FILES.list({ prefix: "a/" })).objects.length).toBe(before);
	});

	it("enforces the per-account limit, counting what is already stored", async () => {
		const user = await newUser();
		const tiny = withLimit("0.000002"); // about 2 KB
		const art = await createArtifact(tiny, user.id, { files: [{ path: "a.txt", content: text(1500) }] });

		await expect(createArtifact(tiny, user.id, { files: [{ path: "b.txt", content: text(1000, "b") }] })).rejects.toMatchObject({
			status: 413,
		});
		await expect(
			updateArtifact(tiny, user.id, art.id, { files: [{ path: "b.txt", content: text(1000, "b") }] }),
		).rejects.toThrow(/Storage limit reached/);
		expect(await blobCount(art.id)).toBe(1);

		// Files the artifact already holds cost nothing, so re-uploading them still works at the limit.
		const again = await updateArtifact(tiny, user.id, art.id, { files: [{ path: "again.txt", content: text(1500) }] });
		expect(again.current_version).toBe(2);
		// Another account has its own allowance, and "0" turns the limit off.
		const other = await newUser();
		await createArtifact(tiny, other.id, { files: [{ path: "b.txt", content: text(1000, "b") }] });
		await createArtifact(withLimit("0"), user.id, { files: [{ path: "big.txt", content: text(5000, "c") }] });
	});
});

describe("uploads to one artifact at the same time", () => {
	const text = (n: number, ch: string) => ch.repeat(n);
	const locks = (id: string) =>
		env.DB.prepare(`SELECT COUNT(*) AS n FROM artifact_write_locks WHERE artifact_id = ?`).bind(id).first<{ n: number }>();

	/** Every file a committed version refers to must still be in storage. */
	async function expectNoMissingFiles(artifactId: string) {
		const { results } = await env.DB.prepare(`SELECT DISTINCT sha256 FROM artifact_files WHERE artifact_id = ?`)
			.bind(artifactId)
			.all<{ sha256: string }>();
		for (const { sha256 } of results) {
			expect(await env.FILES.head(`a/${artifactId}/${sha256}`), `blob ${sha256} of ${artifactId}`).not.toBeNull();
		}
	}

	it("refuses a second file change while one is in progress, and takes over a lock that expired", async () => {
		const user = await newUser();
		const art = await createArtifact(env, user.id, { files: [{ path: "a.txt", content: text(100, "a") }] });
		const hold = (expiresAt: number) =>
			env.DB.prepare(`INSERT OR REPLACE INTO artifact_write_locks (artifact_id, holder, expires_at) VALUES (?, 'someone-else', ?)`)
				.bind(art.id, expiresAt)
				.run();

		await hold(Date.now() + 60_000);
		await expect(updateArtifact(env, user.id, art.id, { files: [{ path: "b.txt", content: "b" }] })).rejects.toMatchObject({
			status: 409,
		});
		await expect(editArtifactFile(env, user.id, art.id, "a.txt", [{ old_str: text(100, "a"), new_str: "x" }], {})).rejects.toMatchObject({
			status: 409,
		});
		// Title-only changes don't touch files and aren't held up.
		expect((await updateArtifact(env, user.id, art.id, { title: "Renamed" })).title).toBe("Renamed");
		expect(await blobCount(art.id)).toBe(1);

		await hold(Date.now() - 1);
		const updated = await updateArtifact(env, user.id, art.id, { files: [{ path: "b.txt", content: "b" }] });
		expect(updated.current_version).toBe(2);
		// The lock is released after a success and after a failure.
		expect((await locks(art.id))!.n).toBe(0);
		await expect(updateArtifact(env, user.id, art.id, { delete_paths: ["nope.txt"] })).rejects.toThrow(/no such file/);
		expect((await locks(art.id))!.n).toBe(0);
	});

	it("can't hold up an artifact that belongs to someone else", async () => {
		const owner = await newUser();
		const stranger = await newUser();
		const art = await createArtifact(env, owner.id, { files: [{ path: "a.txt", content: "a" }] });
		await expect(updateArtifact(env, stranger.id, art.id, { files: [{ path: "b.txt", content: "b" }] })).rejects.toMatchObject({
			status: 404,
		});
		expect((await locks(art.id))!.n).toBe(0);
	});

	it("never leaves a committed version pointing at a deleted file", async () => {
		const user = await newUser();
		const art = await createArtifact(env, user.id, { files: [{ path: "a.txt", content: text(100, "a") }] });
		// The same new bytes arrive twice at once; one of the requests is going to fail validation and clean up.
		const shared = { path: "shared.txt", content: text(400, "s") };
		const results = await Promise.allSettled([
			updateArtifact(env, user.id, art.id, { files: [shared] }),
			updateArtifact(env, user.id, art.id, { files: [shared], delete_paths: ["no-such-file.txt"] }),
			updateArtifact(env, user.id, art.id, { files: [{ ...shared, path: "copy.txt" }] }),
		]);
		expect(results.filter((r) => r.status === "fulfilled").length).toBeGreaterThanOrEqual(1);
		await expectNoMissingFiles(art.id);
		expect((await locks(art.id))!.n).toBe(0);
		const now = (await row(art.id))!;
		// stored_bytes matches what the versions actually refer to.
		await env.DB.prepare(STORED_BYTES_BACKFILL).run();
		expect((await row(art.id))!.stored_bytes).toBe(now.stored_bytes);
	});
});

describe("storage limit under parallel uploads", () => {
	it("lets only as many through as fit, and removes the files of the rest", async () => {
		const user = await newUser();
		const tiny = withLimit("0.000002"); // about 2 KB
		const before = (await env.FILES.list({ prefix: "a/" })).objects.length;
		// Each fits on its own; together they don't. All of them read the account's usage before any commits.
		const results = await Promise.allSettled(
			["p", "q", "r", "s"].map((ch) => createArtifact(tiny, user.id, { files: [{ path: "f.txt", content: ch.repeat(1200) }] })),
		);
		const done = results.filter((r) => r.status === "fulfilled");
		expect(done.length).toBe(1);
		for (const r of results) if (r.status === "rejected") expect(r.reason).toMatchObject({ status: 413 });

		const used = await env.DB.prepare(`SELECT COALESCE(SUM(stored_bytes), 0) AS n, COUNT(*) AS c FROM artifacts WHERE user_id = ?`)
			.bind(user.id)
			.first<{ n: number; c: number }>();
		expect(used).toEqual({ n: 1200, c: 1 });
		expect((await env.FILES.list({ prefix: "a/" })).objects.length).toBe(before + 1);
		// The guard table is only ever used inside a transaction.
		expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM storage_guard`).first<{ n: number }>())!.n).toBe(0);
	});

	it("applies to new versions of an existing artifact too", async () => {
		const user = await newUser();
		const tiny = withLimit("0.000002");
		const art = await createArtifact(tiny, user.id, { files: [{ path: "a.txt", content: "a".repeat(800) }] });
		const other = await createArtifact(tiny, user.id, { files: [{ path: "a.txt", content: "b".repeat(100) }] });
		const results = await Promise.allSettled([
			updateArtifact(tiny, user.id, art.id, { files: [{ path: "x.txt", content: "x".repeat(900) }] }),
			updateArtifact(tiny, user.id, other.id, { files: [{ path: "y.txt", content: "y".repeat(900) }] }),
		]);
		expect(results.filter((r) => r.status === "fulfilled").length).toBe(1);
		const used = await env.DB.prepare(`SELECT COALESCE(SUM(stored_bytes), 0) AS n FROM artifacts WHERE user_id = ?`)
			.bind(user.id)
			.first<{ n: number }>();
		expect(used!.n).toBe(1800);
		expect((await blobCount(art.id)) + (await blobCount(other.id))).toBe(3);
	});
});

describe("links unlocked before this version was deployed", () => {
	it("are revoked by the migration, since they can't be tied to the share's expiry", async () => {
		const user = await newUser();
		const PASSWORD = "open sesame 42";
		const art = await createArtifact(env, user.id, {
			files: [{ path: "index.html", content: "secret" }],
			visibility: "password",
			password: PASSWORD,
		});
		// What the previous version issued after a correct password: no `p` marker.
		const legacy = await signToken(env.SESSION_SECRET, { a: art.id, v: 0, s: art.share_epoch, e: Date.now() + 60 * 60 * 1000 });
		expect((await content(`/t/${legacy}/`)).status).toBe(200);

		await env.DB.prepare(REVOKE_PASSWORD_LINKS).run();
		expect((await content(`/t/${legacy}/`)).status).toBe(410);
		// The share link itself is untouched: the password still opens it.
		const again = await content(`/${art.slug}/`, { method: "POST", body: new URLSearchParams({ password: PASSWORD }) });
		expect(again.status).toBe(303);
		expect((await content(new URL(again.headers.get("location")!).pathname)).status).toBe(200);
	});
});
