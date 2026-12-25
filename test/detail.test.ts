import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createArtifact, pruneVersions, setSharing, updateArtifact } from "../src/server/artifacts.ts";
import { sessionCookieName } from "../src/server/auth.ts";
import { randomId, sha256Hex } from "../src/server/crypto.ts";
import { ensureSchema } from "../src/server/db.ts";
import worker from "../src/server/index.ts";
import { beginAttempt, recordFailure } from "../src/server/throttle.ts";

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

/** The env with a hook that runs before each D1 statement, given its SQL. */
function hookedEnv(before: (sql: string) => Promise<void> | void): Env {
	const wrap = (st: D1PreparedStatement, sql: string): D1PreparedStatement =>
		new Proxy(st, {
			get(t, k) {
				if (k === "bind") return (...a: unknown[]) => wrap(t.bind(...a), sql);
				if (k === "all" || k === "first") {
					return async () => {
						await before(sql);
						return k === "all" ? t.all() : t.first();
					};
				}
				const v = Reflect.get(t, k);
				return typeof v === "function" ? v.bind(t) : v;
			},
		});
	const DB = new Proxy(env.DB, {
		get(t, k) {
			if (k === "prepare") return (sql: string) => wrap(t.prepare(sql), sql);
			const v = Reflect.get(t, k);
			return typeof v === "function" ? v.bind(t) : v;
		},
	});
	return new Proxy(env, { get: (t, k) => (k === "DB" ? DB : Reflect.get(t, k)) });
}

interface Detail {
	version: number;
	viewing_version: number;
	viewing_entry: string;
	files: { path: string; content_type: string; size: number }[];
	versions: { version: number }[];
	failed_password_attempts_24h: number;
}

async function detail(id: string, headers: Record<string, string>, query = "", e: Env = env) {
	const ctx = createExecutionContext();
	const req = new Request(`${env.APP_ORIGIN}/api/artifacts/${id}${query}`, { headers });
	const res = await worker.fetch(req as Parameters<typeof worker.fetch>[0], e, ctx);
	await waitOnExecutionContext(ctx);
	return { status: res.status, body: await res.json<Detail>() };
}

/** Each version has its own entry file, so showing the wrong version's files can't go unnoticed. */
async function threeVersions(userId: string) {
	const art = await createArtifact(env, userId, { title: "Detail", files: [{ path: "one.html", content: "1" }] });
	await updateArtifact(env, userId, art.id, { files: [{ path: "two.html", content: "22" }], delete_paths: ["one.html"], entry: "two.html" });
	return updateArtifact(env, userId, art.id, {
		files: [{ path: "three.html", content: "333" }],
		delete_paths: ["two.html"],
		entry: "three.html",
	});
}

const shown = (b: Detail) => ({ version: b.viewing_version, entry: b.viewing_entry, files: b.files.map((f) => [f.path, f.size]) });
const V1 = { version: 1, entry: "one.html", files: [["one.html", 1]] };
const V3 = { version: 3, entry: "three.html", files: [["three.html", 3]] };

describe("GET /api/artifacts/:id", () => {
	it("shows the requested version, and the current one for a missing or odd version", async () => {
		const user = await newUser();
		const art = await threeVersions(user.id);
		const current = await detail(art.id, user.headers);
		expect(current.status).toBe(200);
		expect(shown(current.body)).toEqual(V3);
		expect(current.body.failed_password_attempts_24h).toBe(0);

		for (const [query, want] of [
			["?version=1", V1],
			["?version=1.0", V1],
			["?version=3", V3],
			...["99", "", "0", "-1", "1.5", "NaN", "Infinity", "1e999", "two"].map((v) => [`?version=${v}`, V3] as const),
		] as const) {
			const { status, body } = await detail(art.id, user.headers, query);
			expect(status, query).toBe(200);
			expect(shown(body), query).toEqual(want);
			expect(Object.keys(body), query).toEqual(Object.keys(current.body));
			expect(body.versions, query).toEqual(current.body.versions);
		}
	});

	it("falls back to the current version's files when the requested version was deleted", async () => {
		const user = await newUser();
		const art = await threeVersions(user.id);
		await pruneVersions(env, user.id, art.id, { version: 2 });
		const { body } = await detail(art.id, user.headers, "?version=2");
		expect(shown(body)).toEqual(V3);
		expect(body.versions.map((v) => v.version)).toEqual([3, 1]);
	});

	it("never shows a version without its files when it is published during the request", async () => {
		const user = await newUser();
		const art = await threeVersions(user.id);
		let published: Promise<unknown> | undefined;
		// Version 4 lands after any files read that started alongside the version list, and before the list itself.
		const e = hookedEnv(async (sql) => {
			if (!sql.includes("FROM artifact_versions")) return;
			await new Promise((r) => setTimeout(r, 50));
			await (published ??= updateArtifact(env, user.id, art.id, { files: [{ path: "four.html", content: "4444" }] }));
		});
		const { body } = await detail(art.id, user.headers, "?version=4", e);
		expect(published).toBeDefined();
		expect(body.viewing_version).toBe(4);
		expect(body.files.map((f) => f.path)).toEqual(["four.html", "three.html"]);
	});

	it("reports failed password attempts for a password-protected artifact only", async () => {
		const user = await newUser();
		const art = await threeVersions(user.id);
		await setSharing(env, user.id, art.id, { visibility: "password", password: "correct horse" });
		for (const ip of ["192.0.2.1", "192.0.2.2"]) {
			const attempt = await beginAttempt(env, art.id, ip);
			if (!attempt.allowed) throw new Error("attempt refused");
			await recordFailure(env, attempt);
		}
		const { body } = await detail(art.id, user.headers, "?version=1");
		expect(body.failed_password_attempts_24h).toBe(2);
		expect(shown(body)).toEqual(V1);
	});

	it("is a 404 for someone else's artifact, without reading anything about it", async () => {
		const [owner, other] = [await newUser(), await newUser()];
		const art = await threeVersions(owner.id);
		const sql: string[] = [];
		const { status, body } = await detail(art.id, other.headers, "", hookedEnv((s) => void sql.push(s)));
		expect(status).toBe(404);
		expect(body).toEqual({ error: `Artifact ${art.id} not found` });
		expect(sql.some((s) => /FROM artifacts\b/.test(s))).toBe(true);
		expect(sql.filter((s) => /artifact_(versions|files)|password_failures/.test(s))).toEqual([]);
	});
});
