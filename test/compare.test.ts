import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
	type ArtifactRow,
	compareFileLists,
	comparePreviewUrl,
	compareVersions,
	createArtifact,
	type FileRow,
	MAX_DIFF_BYTES,
	previewUrl,
	pruneVersions,
	updateArtifact,
} from "../src/server/artifacts.ts";
import { compareScript, handleContent } from "../src/server/content.ts";
import { randomId, sha256Hex } from "../src/server/crypto.ts";
import { ensureSchema } from "../src/server/db.ts";
import worker from "../src/server/index.ts";
import { sessionCookieName } from "../src/server/auth.ts";

beforeAll(() => ensureSchema(env.DB));

async function newUser() {
	const id = randomId(12);
	const now = Date.now();
	await env.DB.prepare(`INSERT INTO users (id, sub, created_at, last_login_at) VALUES (?, ?, ?, ?)`)
		.bind(id, `sub-${id}`, now, now)
		.run();
	const cookie = randomId(32);
	await env.DB.prepare(`INSERT INTO sessions (id_hash, user_id, claims, created_at, expires_at) VALUES (?, ?, '{}', ?, ?)`)
		.bind(await sha256Hex(cookie), id, now, now + 60 * 60 * 1000)
		.run();
	return { id, headers: { cookie: `${sessionCookieName(env)}=${cookie}` } };
}

async function api(path: string, headers: Record<string, string>) {
	const ctx = createExecutionContext();
	const req = new Request(`${env.APP_ORIGIN}/api${path}`, { headers });
	const res = await worker.fetch(req as Parameters<typeof worker.fetch>[0], env, ctx);
	await waitOnExecutionContext(ctx);
	return res;
}

/** The status and error text of a request that should fail, as "404 Version 7 not found". */
async function failure(path: string, headers: Record<string, string>) {
	const res = await api(path, headers);
	return `${res.status} ${(await res.json<{ error: string }>()).error}`;
}

async function content(url: string, headers: Record<string, string> = { "sec-fetch-dest": "iframe" }) {
	const res = await handleContent(new Request(url, { headers }), env);
	return { status: res.status, headers: res.headers, text: await res.text() };
}

/** A database that runs `then` after each call that reaches it: a batch, or a statement run on its own. */
function afterEachCall(db: D1Database, then: () => Promise<void>): D1Database {
	const real = Symbol("real");
	const wrap = <T extends object>(target: T): T =>
		new Proxy(target, {
			get(t, key) {
				if (key === real) return t;
				const value = Reflect.get(t, key);
				if (typeof value !== "function") return value;
				if (key === "prepare" || key === "bind") return (...args: unknown[]) => wrap(value.apply(t, args));
				return async (...args: unknown[]) => {
					const raw = key === "batch" ? [(args[0] as object[]).map((s) => Reflect.get(s, real))] : args;
					const out = await value.apply(t, raw);
					await then();
					return out;
				};
			},
		});
	return wrap(db);
}

/**
 * v1: index.html, style.css, notes.md, logo.png, old.txt
 * v2: index.html and logo.png changed, old.txt removed, new.txt added, style.css and notes.md the same.
 */
async function twoVersions(userId: string): Promise<ArtifactRow> {
	const v1 = await createArtifact(env, userId, {
		title: "Compare me",
		files: [
			{ path: "index.html", content: "<h1>One</h1>\n<p>same</p>\n" },
			{ path: "style.css", content: "body{color:red}" },
			{ path: "notes.md", content: "# Notes" },
			{ path: "logo.png", content: btoa("png-one"), encoding: "base64" },
			{ path: "old.txt", content: "going away" },
		],
	});
	return updateArtifact(env, userId, v1.id, {
		files: [
			{ path: "index.html", content: "<h1>Two</h1>\n<p>same</p>\n" },
			{ path: "logo.png", content: btoa("png-two"), encoding: "base64" },
			{ path: "new.txt", content: "arrived" },
		],
		delete_paths: ["old.txt"],
		message: "Second",
	});
}

const row = (path: string, sha256: string, content_type = "text/plain; charset=utf-8"): FileRow => ({
	artifact_id: "a",
	version: 1,
	path,
	content_type,
	size: sha256.length,
	sha256,
});

describe("compareFileLists", () => {
	it("sorts by path and marks each file added, removed, changed or unchanged by its hash", () => {
		const out = compareFileLists(
			[row("b.txt", "1"), row("a.txt", "2"), row("gone.txt", "3")],
			[row("a.txt", "2"), row("b.txt", "9"), row("c.txt", "4")],
		);
		expect(out.map((f) => [f.path, f.status])).toEqual([
			["a.txt", "unchanged"],
			["b.txt", "changed"],
			["c.txt", "added"],
			["gone.txt", "removed"],
		]);
		expect(out.find((f) => f.path === "c.txt")).toMatchObject({ from: null, to: { size: 1 } });
		expect(out.find((f) => f.path === "gone.txt")).toMatchObject({ from: { size: 1 }, to: null });
	});

	it("treats a move as a removal plus an addition", () => {
		const out = compareFileLists([row("a.txt", "1")], [row("b.txt", "1")]);
		expect(out.map((f) => f.status)).toEqual(["removed", "added"]);
	});

	it("only offers a line diff when every side that has the file is text", () => {
		const out = compareFileLists(
			[row("x.png", "1", "image/png"), row("y.svg", "2", "image/svg+xml"), row("z", "3", "text/plain")],
			[row("x.png", "5", "image/png"), row("y.svg", "6", "image/svg+xml"), row("z", "7", "application/octet-stream")],
		);
		expect(Object.fromEntries(out.map((f) => [f.path, f.text]))).toEqual({ "x.png": false, "y.svg": true, z: false });
	});
});

describe("GET /api/artifacts/:id/compare", () => {
	it("lists file changes and pins each side's preview to its version", async () => {
		const user = await newUser();
		const art = await twoVersions(user.id);
		const res = await api(`/artifacts/${art.id}/compare?from=1&to=2`, user.headers);
		expect(res.status).toBe(200);
		const body = await res.json<{
			from: { version: number; preview_url: string };
			to: { version: number; message: string; preview_url: string };
			files: { path: string; status: string; text: boolean }[];
			max_diff_bytes: number;
		}>();
		expect(body.from.version).toBe(1);
		expect(body.to).toMatchObject({ version: 2, message: "Second" });
		expect(body.max_diff_bytes).toBe(MAX_DIFF_BYTES);
		expect(body.files.map((f) => [f.path, f.status, f.text])).toEqual([
			["index.html", "changed", true],
			["logo.png", "changed", false],
			["new.txt", "added", true],
			["notes.md", "unchanged", true],
			["old.txt", "removed", true],
			["style.css", "unchanged", true],
		]);
		// Each frame shows its own version, even the current one, and gets the scroll script.
		const left = await content(body.from.preview_url);
		const right = await content(body.to.preview_url);
		expect(left.text).toContain("<h1>One</h1>");
		expect(right.text).toContain("<h1>Two</h1>");
		expect(left.text).toContain("artifactsCompare");
	});

	it("works in either order", async () => {
		const user = await newUser();
		const art = await twoVersions(user.id);
		const body = await (await api(`/artifacts/${art.id}/compare?from=2&to=1`, user.headers)).json<{
			files: { path: string; status: string }[];
		}>();
		expect(body.files.find((f) => f.path === "new.txt")!.status).toBe("removed");
		expect(body.files.find((f) => f.path === "old.txt")!.status).toBe("added");
	});

	it("404s for versions that don't exist, naming the one that's missing, and for other people's artifacts", async () => {
		const user = await newUser();
		const other = await newUser();
		const art = await twoVersions(user.id);
		for (const [q, named] of [
			["from=1&to=7", "7"],
			["from=0&to=2", "0"],
			["from=8&to=7", "8"],
			["from=7&to=7", "7"],
			["from=x&to=2", "NaN"],
			["from=1&to=x", "NaN"],
			["from=1.5&to=2", "1.5"],
			["from=1.5&to=x", "1.5"],
			["to=2", "NaN"],
			// A number that can't be a version is named before one that just doesn't exist.
			["from=7&to=1.5", "1.5"],
			["from=1.5&to=7", "1.5"],
		]) {
			expect(await failure(`/artifacts/${art.id}/compare?${q}`, user.headers), q).toBe(`404 Version ${named} not found`);
		}
		// Whose artifact it is comes first, so nobody learns which versions someone else's has.
		for (const q of ["from=1&to=2", "from=1&to=7", "from=x&to=2"]) {
			expect(await failure(`/artifacts/${art.id}/compare?${q}`, other.headers), q).toBe(`404 Artifact ${art.id} not found`);
		}
		expect((await api(`/artifacts/${art.id}/compare?from=1&to=2`, {})).status).toBe(401);
	});

	it("isn't confused by a version being deleted while it reads", async () => {
		const user = await newUser();
		const art = await twoVersions(user.id);
		let pruned = false;
		// Deletes version 1 as soon as the first database call has been answered.
		const DB = afterEachCall(env.DB, async () => {
			if (pruned) return;
			pruned = true;
			await pruneVersions(env, user.id, art.id, { keep: 1 });
		});
		const { files } = await compareVersions({ ...env, DB }, art, 2, 1);
		expect(pruned).toBe(true);
		expect(files.find((f) => f.path === "style.css")!.status).toBe("unchanged");
	});
});

describe("GET /api/artifacts/:id/text", () => {
	const text = (user: { headers: Record<string, string> }, id: string, version: number, path: string) =>
		api(`/artifacts/${id}/text?${new URLSearchParams({ version: String(version), path })}`, user.headers);

	it("returns a text file from the version asked for", async () => {
		const user = await newUser();
		const art = await twoVersions(user.id);
		expect(await (await text(user, art.id, 1, "index.html")).json()).toEqual({ text: "<h1>One</h1>\n<p>same</p>\n" });
		expect(await (await text(user, art.id, 2, "index.html")).json()).toEqual({ text: "<h1>Two</h1>\n<p>same</p>\n" });
		expect(await (await text(user, art.id, 1, "old.txt")).json()).toEqual({ text: "going away" });
	});

	it("refuses binary files, files over the limit, missing files and other users", async () => {
		const user = await newUser();
		const other = await newUser();
		const art = await twoVersions(user.id);
		const refusal = (who: typeof user, version: number | string, path: string) =>
			failure(`/artifacts/${art.id}/text?${new URLSearchParams({ version: String(version), path })}`, who.headers);
		expect(await refusal(user, 1, "logo.png")).toBe(`400 "logo.png" isn't a text file`);
		expect(await refusal(user, 2, "old.txt")).toBe(`404 No file "old.txt" in version 2`);
		expect(await refusal(user, 2, "")).toBe(`404 No file "" in version 2`);
		// With no such version, that is what's reported, whether or not another version has the file.
		expect(await refusal(user, 9, "index.html")).toBe("404 Version 9 not found");
		expect(await refusal(user, 9, "nope.txt")).toBe("404 Version 9 not found");
		expect(await refusal(user, "x", "index.html")).toBe("404 Version NaN not found");
		expect(await refusal(user, 1.5, "index.html")).toBe("404 Version 1.5 not found");
		expect(await failure(`/artifacts/${art.id}/text?path=index.html`, user.headers)).toBe("404 Version NaN not found");
		expect(await refusal(other, 1, "index.html")).toBe(`404 Artifact ${art.id} not found`);
		expect(await refusal(other, 9, "index.html")).toBe(`404 Artifact ${art.id} not found`);

		const big = await updateArtifact(env, user.id, art.id, { files: [{ path: "big.txt", content: "x".repeat(MAX_DIFF_BYTES + 1) }] });
		expect(await refusal(user, big.current_version, "big.txt")).toBe(`413 "big.txt" is too big to compare line by line`);
	});
});

describe("compare previews on the content origin", () => {
	it("append the scroll script to web pages and text viewers, and only with a compare link", async () => {
		const user = await newUser();
		const art = await twoVersions(user.id);
		const script = compareScript(env);

		const page = await content(await comparePreviewUrl(env, art, 1));
		expect(page.status).toBe(200);
		expect(page.text).toBe(`<h1>One</h1>\n<p>same</p>\n${script}`);
		expect(page.headers.get("etag")).toBeNull();

		const notes = await content(`${await comparePreviewUrl(env, art, 1)}notes.md`);
		expect(notes.text.endsWith(script)).toBe(true);

		// Ordinary previews, raw bytes and downloads are left alone.
		expect((await content(await previewUrl(env, art, 1))).text).not.toContain("artifactsCompare");
		expect((await content(`${await comparePreviewUrl(env, art, 1)}index.html?raw=1`)).text).not.toContain("artifactsCompare");
		expect((await content(`${await comparePreviewUrl(env, art, 1)}index.html?download=1`)).text).not.toContain(
			"artifactsCompare",
		);
		// A page's own fetch of a file isn't a navigation, so it gets the stored bytes.
		expect((await content(`${await comparePreviewUrl(env, art, 1)}index.html`, { "sec-fetch-dest": "empty" })).text).toBe(
			"<h1>One</h1>\n<p>same</p>\n",
		);
	});

	it("only talks to the dashboard's origin", () => {
		const script = compareScript(env);
		expect(script).toContain(`O=${JSON.stringify(new URL(env.APP_ORIGIN).origin)}`);
		expect(script).toContain("e.origin!==O");
		expect(script).toContain("e.source!==P");
		expect(script.match(/<\/script>/g)).toHaveLength(1);
	});

	it("stop working with the rest of the artifact's links", async () => {
		const user = await newUser();
		const art = await twoVersions(user.id);
		const url = await comparePreviewUrl(env, art, 1);
		await env.DB.prepare(`UPDATE artifacts SET share_epoch = share_epoch + 1 WHERE id = ?`).bind(art.id).run();
		expect((await content(url)).status).toBe(410);
	});
});
