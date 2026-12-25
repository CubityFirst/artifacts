import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { type ArtifactRow, createArtifact, previewUrl, setSharing, trashArtifact, updateArtifact } from "../src/server/artifacts.ts";
import { handleContent } from "../src/server/content.ts";
import { signToken } from "../src/server/crypto.ts";
import { ensureSchema } from "../src/server/db.ts";

const USER = "u_content";
const HOUR = 60 * 60 * 1000;

beforeAll(async () => {
	await ensureSchema(env.DB);
	await env.DB.prepare(`INSERT OR IGNORE INTO users (id, sub, created_at, last_login_at) VALUES (?, ?, 0, 0)`)
		.bind(USER, "sub-content")
		.run();
});

/** v1 opens start.html, which v2 no longer has. v2 opens index.html; shared.css is in both, with different contents. */
async function site(sharing: Parameters<typeof setSharing>[3] = { visibility: "link" }): Promise<ArtifactRow> {
	const v1 = await createArtifact(env, USER, {
		title: "Site",
		files: [
			{ path: "start.html", content: "<h1>Old start</h1>" },
			{ path: "shared.css", content: "/* old */" },
			{ path: "gone.txt", content: "only in v1" },
		],
		entry: "start.html",
	});
	await updateArtifact(env, USER, v1.id, {
		files: [
			{ path: "index.html", content: "<h1>New index</h1>" },
			{ path: "shared.css", content: "/* new */" },
			{ path: "docs/index.html", content: "<h1>Docs</h1>" },
			{ path: "docs/guide.md", content: "# Guide" },
		],
		entry: "index.html",
		replace_all: true,
	});
	return setSharing(env, USER, v1.id, sharing);
}

const expire = (id: string) => env.DB.prepare(`UPDATE artifacts SET expires_at = ? WHERE id = ?`).bind(Date.now() - 1000, id).run();

async function open(url: string, init: RequestInit = {}, e: Env = env) {
	const res = await handleContent(new Request(url, { redirect: "manual", ...init }), e);
	return { status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() };
}

const slugUrl = (art: ArtifactRow) => `${env.CONTENT_ORIGIN}/${art.slug}/`;

/** The same bindings, with every D1 trip recorded: a batch is one, and so is each statement run on its own. */
function countingTrips() {
	const trips: string[] = [];
	const raw = new WeakMap<object, D1PreparedStatement>();
	const statement = (s: D1PreparedStatement, sql: string): D1PreparedStatement => {
		const wrapped = {
			bind: (...args: unknown[]) => statement(s.bind(...args), sql),
			first: () => (trips.push(sql), s.first()),
			all: () => (trips.push(sql), s.all()),
			run: () => (trips.push(sql), s.run()),
		} as unknown as D1PreparedStatement;
		raw.set(wrapped, s);
		return wrapped;
	};
	const DB = {
		prepare: (sql: string) => statement(env.DB.prepare(sql), sql),
		batch: (list: D1PreparedStatement[]) => (trips.push("batch"), env.DB.batch(list.map((s) => raw.get(s)!))),
	};
	return { env: Object.create(env, { DB: { value: DB } }) as Env, trips };
}

describe("a refused visitor can't tell whether a file exists", () => {
	const refused: [name: string, status: number, says: string, trips: number, base: () => Promise<string>][] = [
		["private", 404, "Nothing here", 1, async () => slugUrl(await site({ visibility: "private" }))],
		["password-protected", 200, "password", 1, async () => slugUrl(await site({ visibility: "password", password: "open sesame" }))],
		[
			"expired",
			410,
			"This link has expired",
			1,
			async () => {
				const art = await site();
				await expire(art.id);
				return slugUrl(art);
			},
		],
		[
			"trashed, by its link",
			404,
			"Nothing here",
			1,
			async () => {
				const art = await site();
				await trashArtifact(env, USER, art.id);
				return slugUrl(art);
			},
		],
		[
			"trashed, by a signed link",
			404,
			"Nothing here",
			1,
			async () => {
				const art = await site();
				const url = await previewUrl(env, art);
				await trashArtifact(env, USER, art.id);
				return url;
			},
		],
		[
			"a revoked signed link",
			410,
			"Link expired",
			1,
			async () => {
				const art = await site();
				return previewUrl(env, { ...art, share_epoch: art.share_epoch - 1 });
			},
		],
		[
			"a password link whose share has expired",
			410,
			"This link has expired",
			1,
			async () => {
				const art = await site({ visibility: "password", password: "open sesame" });
				await expire(art.id);
				const token = await signToken(env.SESSION_SECRET, { a: art.id, v: 0, s: art.share_epoch, e: Date.now() + HOUR, p: 1 });
				return `${env.CONTENT_ORIGIN}/t/${token}/`;
			},
		],
		["an expired signed link", 410, "timed out", 0, async () => previewUrl(env, await site(), 0, -1000)],
		[
			"a tampered signed link",
			410,
			"timed out",
			0,
			async () => {
				const url = await previewUrl(env, await site());
				const [payload, signature] = url.split("/").at(-2)!.split(".");
				const forged = `${payload}.${signature![0] === "A" ? "B" : "A"}${signature!.slice(1)}`;
				return `${env.CONTENT_ORIGIN}/t/${forged}/`;
			},
		],
	];

	it.each(refused)("%s", async (_name, status, says, trips, makeBase) => {
		const base = await makeBase();
		for (const method of ["GET", "HEAD"]) {
			const missing = await open(`${base}nope.css`, { method });
			expect(missing.status).toBe(status);
			if (method === "GET") expect(missing.body).toContain(says);
			for (const path of ["", "index.html", "shared.css", "docs/guide.md", "docs/", "docs", "gone.txt", "nope", "%00"]) {
				expect(await open(`${base}${path}`, { method }), `${method} ${path}`).toEqual(missing);
			}
		}
		const counting = countingTrips();
		await open(`${base}shared.css`, {}, counting.env);
		// 0: a bad or expired signature is turned away before any query.
		expect(counting.trips).toHaveLength(trips);
	});
});

describe("files of the current version", () => {
	it("arrive in one D1 trip together with the artifact, by link and by signed link", async () => {
		const art = await site();
		for (const base of [slugUrl(art), await previewUrl(env, art)]) {
			for (const [path, body] of [
				["", "<h1>New index</h1>"],
				["shared.css", "/* new */"],
				["docs/index.html", "<h1>Docs</h1>"],
			]) {
				const counting = countingTrips();
				const res = await open(`${base}${path}`, {}, counting.env);
				expect([res.status, res.body], path).toEqual([200, body]);
				expect(counting.trips, path).toEqual(["batch"]);
			}
		}
	});

	it("fall back to a folder's index.html, and name the file that's missing", async () => {
		const art = await site();
		for (const base of [slugUrl(art), await previewUrl(env, art)]) {
			for (const path of ["docs/", "docs"]) expect((await open(`${base}${path}`)).body).toBe("<h1>Docs</h1>");
			for (const path of ["nope.css", "gone.txt", "start.html", "nope/"]) {
				const res = await open(`${base}${path}`);
				expect(res.status).toBe(404);
				expect(res.body).toContain(path);
				expect(res.body).toContain("in this artifact.");
			}
		}
	});

	it("open an entry inside a folder at its own URL", async () => {
		const art = await createArtifact(env, USER, {
			title: "Nested",
			files: [{ path: "site/index.html", content: "<h1>Nested</h1>" }],
			visibility: "link",
		});
		const res = await open(`${slugUrl(art)}?x=1`);
		expect([res.status, res.headers.location]).toEqual([302, `${slugUrl(art)}site/index.html?x=1`]);
	});

	it("answer HEAD, range and If-None-Match requests", async () => {
		const url = `${slugUrl(await site())}shared.css`;
		const get = await open(url);
		expect(get.headers["cache-control"]).toBe("public, no-cache");
		expect(await open(url, { method: "HEAD" })).toEqual({ ...get, body: "" });

		const range = await open(url, { headers: { range: "bytes=3-5" } });
		expect([range.status, range.body, range.headers["content-range"]]).toEqual([206, "new", "bytes 3-5/9"]);

		const cached = await open(url, { headers: { "if-none-match": get.headers.etag! } });
		expect([cached.status, cached.body]).toEqual([304, ""]);
	});
});

describe("a signed link to an old version", () => {
	it("serves that version's entry and files, never the current ones", async () => {
		const base = await previewUrl(env, await site(), 1);
		expect((await open(base)).body).toBe("<h1>Old start</h1>");
		expect((await open(`${base}shared.css`)).body).toBe("/* old */");
		expect((await open(`${base}gone.txt`)).body).toBe("only in v1");
		for (const path of ["index.html", "docs/", "docs/guide.md"]) expect((await open(`${base}${path}`)).status, path).toBe(404);
	});

	it("says so when the version doesn't exist", async () => {
		const res = await open(await previewUrl(env, await site(), 9));
		expect(res.status).toBe(404);
		expect(res.body).toContain("This version of the artifact doesn&#39;t exist.");
	});
});
