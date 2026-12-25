import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
	type ArtifactRow,
	createArtifact,
	estimatePrune,
	listVersions,
	previewUrl,
	pruneVersions,
	restoreVersion,
	trashArtifact,
	updateArtifact,
} from "../src/server/artifacts.ts";
import { sessionCookieName } from "../src/server/auth.ts";
import { randomId, sha256Hex } from "../src/server/crypto.ts";
import { ensureSchema, STORED_BYTES_BACKFILL } from "../src/server/db.ts";
import worker from "../src/server/index.ts";

const DAY = 24 * 60 * 60 * 1000;
const text = (n: number, ch: string) => ch.repeat(n);

beforeAll(() => ensureSchema(env.DB));

async function newUser() {
	const id = randomId(12);
	const now = Date.now();
	await env.DB.prepare(`INSERT INTO users (id, sub, created_at, last_login_at) VALUES (?, ?, ?, ?)`)
		.bind(id, `sub-${id}`, now, now)
		.run();
	const cookie = randomId(32);
	await env.DB.prepare(`INSERT INTO sessions (id_hash, user_id, claims, created_at, expires_at) VALUES (?, ?, '{}', ?, ?)`)
		.bind(await sha256Hex(cookie), id, now, now + DAY)
		.run();
	return { id, cookie };
}

async function call(request: Request) {
	const ctx = createExecutionContext();
	const res = await worker.fetch(request as Parameters<typeof worker.fetch>[0], env, ctx);
	await waitOnExecutionContext(ctx);
	return res;
}

function dashboard(cookie: string, method: string, path: string, body?: unknown) {
	return call(
		new Request(`${env.APP_ORIGIN}/api${path}`, {
			method,
			headers: {
				cookie: `${sessionCookieName(env)}=${cookie}`,
				origin: env.APP_ORIGIN,
				...(body !== undefined ? { "content-type": "application/json" } : {}),
			},
			body: body !== undefined ? JSON.stringify(body) : undefined,
		}),
	);
}

const row = (id: string) => env.DB.prepare(`SELECT * FROM artifacts WHERE id = ?`).bind(id).first<ArtifactRow>();
const blobs = async (id: string) => (await env.FILES.list({ prefix: `a/${id}/` })).objects.length;
const versionNumbers = async (id: string) => (await listVersions(env, id)).map((v) => v.version);
/**
 * The same bindings with a different storage limit. defineProperty, not assignment: `env` is a proxy, and assigning
 * on an object that inherits from it goes through the proxy's set trap, changing the limit for every later test.
 */
const withLimit = (gb: string): Env => Object.defineProperty(Object.create(env), "STORAGE_LIMIT_GB", { value: gb }) as Env;

/** What the migration's backfill would set stored_bytes to, from the file table alone. */
async function backfilled(id: string) {
	const stored = (await row(id))!.stored_bytes;
	await env.DB.prepare(STORED_BYTES_BACKFILL).run();
	const fresh = (await row(id))!.stored_bytes;
	await env.DB.prepare(`UPDATE artifacts SET stored_bytes = ? WHERE id = ?`).bind(stored, id).run();
	return fresh;
}

/** Every file a remaining version refers to must still be in storage. */
async function expectNoMissingFiles(id: string) {
	const { results } = await env.DB.prepare(`SELECT DISTINCT sha256 FROM artifact_files WHERE artifact_id = ?`)
		.bind(id)
		.all<{ sha256: string }>();
	for (const { sha256 } of results) expect(await env.FILES.head(`a/${id}/${sha256}`), `blob ${sha256}`).not.toBeNull();
}

/**
 * v1: a.txt = A (1000 B)
 * v2: a.txt = B (700 B), shared.txt = S (300 B)
 * v3: a.txt = C (500 B), shared.txt = S
 * v4: a.txt = A again (v1's bytes), shared.txt = S. Current.
 */
async function history(userId: string) {
	const art = await createArtifact(env, userId, { files: [{ path: "a.txt", content: text(1000, "A") }] });
	await updateArtifact(env, userId, art.id, {
		files: [
			{ path: "a.txt", content: text(700, "B") },
			{ path: "shared.txt", content: text(300, "S") },
		],
	});
	await updateArtifact(env, userId, art.id, { files: [{ path: "a.txt", content: text(500, "C") }] });
	const last = await updateArtifact(env, userId, art.id, { files: [{ path: "a.txt", content: text(1000, "A") }] });
	expect(last.current_version).toBe(4);
	expect(last.stored_bytes).toBe(1000 + 700 + 300 + 500);
	expect(await blobs(art.id)).toBe(4);
	return last;
}

describe("deleting one old version", () => {
	it("removes the files only it used, keeps shared ones, and recomputes stored_bytes", async () => {
		const user = await newUser();
		const art = await history(user.id);

		// v1's only file is also in v4, so deleting it frees nothing.
		expect(await estimatePrune(env, user.id, art.id, { version: 1 })).toEqual({ versions: [1], freed_bytes: 0 });
		expect(await pruneVersions(env, user.id, art.id, { version: 1 })).toEqual({ versions: [1], freed_bytes: 0 });
		expect(await versionNumbers(art.id)).toEqual([4, 3, 2]);
		expect(await blobs(art.id)).toBe(4);
		expect((await row(art.id))!.stored_bytes).toBe(2500);

		// v2's B is only in v2; S is shared with v3 and v4.
		expect(await estimatePrune(env, user.id, art.id, { version: 2 })).toEqual({ versions: [2], freed_bytes: 700 });
		expect(await pruneVersions(env, user.id, art.id, { version: 2 })).toEqual({ versions: [2], freed_bytes: 700 });
		expect(await versionNumbers(art.id)).toEqual([4, 3]);
		expect(await blobs(art.id)).toBe(3);
		expect((await row(art.id))!.stored_bytes).toBe(1800);
		expect(await backfilled(art.id)).toBe(1800);
		await expectNoMissingFiles(art.id);
		// Nothing else about the artifact changes.
		expect(await row(art.id)).toMatchObject({ current_version: 4, entry: art.entry, size_bytes: art.size_bytes });
	});

	it("never deletes the current version, and 404s for unknown versions and other users", async () => {
		const user = await newUser();
		const art = await history(user.id);
		await expect(pruneVersions(env, user.id, art.id, { version: 4 })).rejects.toMatchObject({ status: 400 });
		await expect(estimatePrune(env, user.id, art.id, { version: 4 })).rejects.toMatchObject({ status: 400 });
		await expect(pruneVersions(env, user.id, art.id, { version: 9 })).rejects.toMatchObject({ status: 404 });
		await expect(pruneVersions(env, user.id, art.id, { version: 1.5 })).rejects.toMatchObject({ status: 400 });
		const other = await newUser();
		await expect(pruneVersions(env, other.id, art.id, { version: 1 })).rejects.toMatchObject({ status: 404 });
		await expect(estimatePrune(env, other.id, art.id, { version: 1 })).rejects.toMatchObject({ status: 404 });
		expect(await versionNumbers(art.id)).toEqual([4, 3, 2, 1]);
		expect(await blobs(art.id)).toBe(4);
	});

	it("is refused for an artifact in trash", async () => {
		const user = await newUser();
		const art = await history(user.id);
		await trashArtifact(env, user.id, art.id);
		await expect(pruneVersions(env, user.id, art.id, { version: 1 })).rejects.toMatchObject({ status: 404 });
		expect(await versionNumbers(art.id)).toEqual([4, 3, 2, 1]);
	});
});

describe("keeping only the latest versions", () => {
	it("deletes everything older, frees what only those used, and keeps the current version", async () => {
		const user = await newUser();
		const art = await history(user.id);

		// Keeping 2 deletes v1 and v2: B goes, A stays (v4 uses it), S stays (v3 and v4 use it).
		expect(await estimatePrune(env, user.id, art.id, { keep: 2 })).toEqual({ versions: [2, 1], freed_bytes: 700 });
		expect(await versionNumbers(art.id)).toEqual([4, 3, 2, 1]);
		expect(await pruneVersions(env, user.id, art.id, { keep: 2 })).toEqual({ versions: [2, 1], freed_bytes: 700 });
		expect(await versionNumbers(art.id)).toEqual([4, 3]);

		// Asking to keep more than there are deletes nothing.
		expect(await pruneVersions(env, user.id, art.id, { keep: 5 })).toEqual({ versions: [], freed_bytes: 0 });

		// Keeping 1 leaves only the current version: C goes.
		expect(await pruneVersions(env, user.id, art.id, { keep: 1 })).toEqual({ versions: [3], freed_bytes: 500 });
		expect(await versionNumbers(art.id)).toEqual([4]);
		expect(await blobs(art.id)).toBe(2);
		expect((await row(art.id))!.stored_bytes).toBe(1300);
		expect(await backfilled(art.id)).toBe(1300);
		await expectNoMissingFiles(art.id);
	});

	it("skips gaps left by earlier deletes", async () => {
		const user = await newUser();
		const art = await history(user.id);
		await pruneVersions(env, user.id, art.id, { version: 3 });
		// The latest two are now v4 and v2.
		expect((await pruneVersions(env, user.id, art.id, { keep: 2 })).versions).toEqual([1]);
		expect(await versionNumbers(art.id)).toEqual([4, 2]);
		await expectNoMissingFiles(art.id);
	});

	it("rejects keep values below 1 or not whole", async () => {
		const user = await newUser();
		const art = await history(user.id);
		for (const keep of [0, -1, 1.5, Number.NaN]) {
			await expect(pruneVersions(env, user.id, art.id, { keep })).rejects.toMatchObject({ status: 400 });
		}
		expect(await versionNumbers(art.id)).toEqual([4, 3, 2, 1]);
	});

	it("frees room under the storage limit", async () => {
		const user = await newUser();
		const tiny = withLimit("0.000002"); // about 2 KB
		const art = await createArtifact(tiny, user.id, { files: [{ path: "a.txt", content: text(1200, "a") }] });
		await updateArtifact(tiny, user.id, art.id, { files: [{ path: "a.txt", content: text(800, "b") }] });
		await expect(
			updateArtifact(tiny, user.id, art.id, { files: [{ path: "a.txt", content: text(1000, "c") }] }),
		).rejects.toMatchObject({ status: 413 });

		await pruneVersions(tiny, user.id, art.id, { keep: 1 });
		const next = await updateArtifact(tiny, user.id, art.id, { files: [{ path: "a.txt", content: text(1000, "c") }] });
		expect(next.current_version).toBe(3);
		expect(next.stored_bytes).toBe(1800);
	});
});

describe("links and restores of a deleted version", () => {
	async function fetchContent(url: string) {
		const res = await call(new Request(url, { headers: { "sec-fetch-dest": "iframe" } }));
		return { status: res.status, text: await res.text() };
	}

	it("preview links to it fail cleanly; the current version still opens", async () => {
		const user = await newUser();
		const art = await history(user.id);
		const oldLink = await previewUrl(env, art, 2);
		expect((await fetchContent(oldLink)).text).toContain("BBBB");
		expect((await fetchContent(`${oldLink}shared.txt`)).status).toBe(200);

		await pruneVersions(env, user.id, art.id, { version: 2 });
		expect((await fetchContent(oldLink)).status).toBe(404);
		expect((await fetchContent(`${oldLink}a.txt`)).status).toBe(404);
		expect((await fetchContent(`${oldLink}shared.txt`)).status).toBe(404);
		expect((await fetchContent(`${oldLink}?zip=1`)).status).toBe(404);
		const current = await fetchContent(await previewUrl(env, art));
		expect(current.status).toBe(200);
		expect(current.text).toContain("AAAA");
	});

	it("restoring it is a 404 and adds no version", async () => {
		const user = await newUser();
		const art = await history(user.id);
		await pruneVersions(env, user.id, art.id, { version: 2 });
		await expect(restoreVersion(env, user.id, art.id, 2)).rejects.toMatchObject({ status: 404 });
		expect((await row(art.id))!.current_version).toBe(4);
		// A remaining old version still restores, with all its files present.
		const restored = await restoreVersion(env, user.id, art.id, 3);
		expect(restored.current_version).toBe(5);
		await expectNoMissingFiles(art.id);
	});

	it("the dashboard falls back to the current version when asked for a deleted one", async () => {
		const user = await newUser();
		const art = await history(user.id);
		await pruneVersions(env, user.id, art.id, { version: 2 });
		const res = await dashboard(user.cookie, "GET", `/artifacts/${art.id}?version=2`);
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ viewing_version: 4 });
	});
});

describe("the write lock", () => {
	const hold = (id: string) =>
		env.DB.prepare(`INSERT OR REPLACE INTO artifact_write_locks (artifact_id, holder, expires_at) VALUES (?, 'someone-else', ?)`)
			.bind(id, Date.now() + 60_000)
			.run();
	const release = (id: string) => env.DB.prepare(`DELETE FROM artifact_write_locks WHERE artifact_id = ?`).bind(id).run();

	it("makes a delete wait out an upload or restore in progress (409), changing nothing", async () => {
		const user = await newUser();
		const art = await history(user.id);
		await hold(art.id);
		await expect(pruneVersions(env, user.id, art.id, { version: 2 })).rejects.toMatchObject({ status: 409 });
		await expect(pruneVersions(env, user.id, art.id, { keep: 1 })).rejects.toMatchObject({ status: 409 });
		// Restores take the lock too, so one can't commit a version pointing at files a delete is removing.
		await expect(restoreVersion(env, user.id, art.id, 2)).rejects.toMatchObject({ status: 409 });
		expect(await versionNumbers(art.id)).toEqual([4, 3, 2, 1]);
		expect(await blobs(art.id)).toBe(4);
		// The estimate only reads, so it still answers.
		expect((await estimatePrune(env, user.id, art.id, { keep: 1 })).freed_bytes).toBe(1200);

		await release(art.id);
		await pruneVersions(env, user.id, art.id, { keep: 1 });
		expect(await env.DB.prepare(`SELECT 1 FROM artifact_write_locks WHERE artifact_id = ?`).bind(art.id).first()).toBeNull();
	});

	it("deletes and uploads in parallel never leave a version pointing at a missing file", async () => {
		const user = await newUser();
		for (let round = 0; round < 3; round++) {
			const art = await history(user.id);
			// Re-uploads v2's B, which the delete is about to remove. Each either succeeds or is turned away cleanly
			// (409 while another holds the lock; 404 restoring v2 after it was deleted). Either way every remaining
			// version's files must exist.
			const results = await Promise.allSettled([
				pruneVersions(env, user.id, art.id, { version: 2 }),
				updateArtifact(env, user.id, art.id, { files: [{ path: "b.txt", content: text(700, "B") }] }),
				restoreVersion(env, user.id, art.id, 2),
			]);
			expect(results.some((r) => r.status === "fulfilled")).toBe(true);
			for (const r of results) {
				if (r.status === "rejected") expect(r.reason).toMatchObject({ status: expect.toBeOneOf([404, 409]) });
			}
			await expectNoMissingFiles(art.id);
			expect((await row(art.id))!.stored_bytes).toBe(await backfilled(art.id));
		}
	});

	/** `env` whose R2 bucket runs `hook` before the first put, as if the request had stalled there. */
	function stallOnFirstPut(hook: () => Promise<void>): Env {
		let first = true;
		const files = new Proxy(env.FILES, {
			get(target, prop) {
				if (prop === "put") {
					return async (...args: Parameters<R2Bucket["put"]>) => {
						if (first) {
							first = false;
							await hook();
						}
						return target.put(...args);
					};
				}
				const value = Reflect.get(target, prop);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		return Object.defineProperty(Object.create(env), "FILES", { value: files }) as Env;
	}

	it("an upload that outlived its lock can't commit a version using files a delete removed meanwhile", async () => {
		const user = await newUser();
		const art = await history(user.id);
		const expireLocks = () =>
			env.DB.prepare(`UPDATE artifact_write_locks SET expires_at = 0 WHERE artifact_id = ?`).bind(art.id).run();
		// The upload stalls after deciding B (only in v2) needn't be written again. Its lock expires, and a delete of
		// v2 takes over the lock and removes B.
		const slow = stallOnFirstPut(async () => {
			await expireLocks();
			expect(await pruneVersions(env, user.id, art.id, { version: 2 })).toMatchObject({ freed_bytes: 700 });
		});
		await expect(
			updateArtifact(slow, user.id, art.id, {
				files: [
					{ path: "new.txt", content: text(100, "N") },
					{ path: "b-again.txt", content: text(700, "B") },
				],
			}),
		).rejects.toMatchObject({ status: 409 });
		expect((await row(art.id))!.current_version).toBe(4);
		await expectNoMissingFiles(art.id);
		expect((await row(art.id))!.stored_bytes).toBe(await backfilled(art.id));
	});

	it("a delete that outlived its lock changes nothing", async () => {
		const user = await newUser();
		const art = await history(user.id);
		// Expire the lock between the delete taking it and its transaction. Before the batch that takes it, this does nothing.
		const db = new Proxy(env.DB, {
			get(target, prop) {
				if (prop === "batch") {
					return async (statements: D1PreparedStatement[]) => {
						await env.DB.prepare(`UPDATE artifact_write_locks SET expires_at = 0 WHERE artifact_id = ?`).bind(art.id).run();
						return target.batch(statements);
					};
				}
				const value = Reflect.get(target, prop);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const slow = Object.defineProperty(Object.create(env), "DB", { value: db }) as Env;
		await expect(pruneVersions(slow, user.id, art.id, { version: 2 })).rejects.toMatchObject({ status: 409 });
		expect(await versionNumbers(art.id)).toEqual([4, 3, 2, 1]);
		expect(await blobs(art.id)).toBe(4);
		expect((await row(art.id))!.stored_bytes).toBe(2500);
	});
});

describe("confirming what keep-N deletes", () => {
	it("refuses if a new version changed what keep-N covers since the estimate", async () => {
		const user = await newUser();
		const art = await history(user.id);
		const { versions } = await estimatePrune(env, user.id, art.id, { keep: 2 });
		expect(versions).toEqual([2, 1]);
		// Someone publishes v5 while the dialog is open: keeping 2 would now delete v3 as well.
		await updateArtifact(env, user.id, art.id, { files: [{ path: "a.txt", content: text(10, "D") }] });
		await expect(pruneVersions(env, user.id, art.id, { keep: 2, expect: versions })).rejects.toMatchObject({ status: 409 });
		expect(await versionNumbers(art.id)).toEqual([5, 4, 3, 2, 1]);
		// With the fresh estimate it goes ahead.
		const fresh = await estimatePrune(env, user.id, art.id, { keep: 2 });
		expect(await pruneVersions(env, user.id, art.id, { keep: 2, expect: fresh.versions })).toMatchObject({ versions: [3, 2, 1] });
	});
});

describe("dashboard API", () => {
	it("estimates, deletes one version and keeps the latest N", async () => {
		const user = await newUser();
		const art = await history(user.id);

		let res = await dashboard(user.cookie, "GET", `/artifacts/${art.id}/versions/delete-estimate?keep=1`);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ versions: [3, 2, 1], freed_bytes: 1200 });
		res = await dashboard(user.cookie, "GET", `/artifacts/${art.id}/versions/delete-estimate?version=2`);
		expect(await res.json()).toEqual({ versions: [2], freed_bytes: 700 });
		expect((await dashboard(user.cookie, "GET", `/artifacts/${art.id}/versions/delete-estimate`)).status).toBe(400);

		res = await dashboard(user.cookie, "DELETE", `/artifacts/${art.id}/versions/2`);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ versions: [2], freed_bytes: 700 });
		expect((await dashboard(user.cookie, "DELETE", `/artifacts/${art.id}/versions/2`)).status).toBe(404);
		expect((await dashboard(user.cookie, "DELETE", `/artifacts/${art.id}/versions/4`)).status).toBe(400);

		// "Keep N" from the dashboard must say which versions the user confirmed.
		expect((await dashboard(user.cookie, "POST", `/artifacts/${art.id}/versions/prune`, { keep: 1 })).status).toBe(400);
		expect((await dashboard(user.cookie, "POST", `/artifacts/${art.id}/versions/prune`, { keep: 1, expect: [3] })).status).toBe(409);
		expect(await versionNumbers(art.id)).toEqual([4, 3, 1]);
		res = await dashboard(user.cookie, "POST", `/artifacts/${art.id}/versions/prune`, { keep: 1, expect: [3, 1] });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ versions: [3, 1], freed_bytes: 500 });
		expect((await dashboard(user.cookie, "POST", `/artifacts/${art.id}/versions/prune`, { keep: 0, expect: [] })).status).toBe(400);
		expect((await dashboard(user.cookie, "POST", `/artifacts/${art.id}/versions/prune`, {})).status).toBe(400);
		expect(await versionNumbers(art.id)).toEqual([4]);
	});

	it("is 404 for someone else's artifact", async () => {
		const owner = await newUser();
		const other = await newUser();
		const art = await history(owner.id);
		// With the owner holding the lock, a 404 (not a 409) shows ownership is checked before the lock is even tried.
		await env.DB.prepare(`INSERT INTO artifact_write_locks (artifact_id, holder, expires_at) VALUES (?, 'owner', ?)`)
			.bind(art.id, Date.now() + 60_000)
			.run();
		expect((await dashboard(other.cookie, "DELETE", `/artifacts/${art.id}/versions/2`)).status).toBe(404);
		expect((await dashboard(other.cookie, "POST", `/artifacts/${art.id}/versions/prune`, { keep: 1, expect: [3, 2, 1] })).status).toBe(404);
		expect((await dashboard(other.cookie, "GET", `/artifacts/${art.id}/versions/delete-estimate?keep=1`)).status).toBe(404);
		expect((await dashboard(owner.cookie, "DELETE", `/artifacts/${art.id}/versions/2`)).status).toBe(409);
		expect(await versionNumbers(art.id)).toEqual([4, 3, 2, 1]);
	});

	it("rejects values that aren't whole numbers instead of coercing them", async () => {
		const user = await newUser();
		const art = await history(user.id);
		const prune = (body: unknown) => dashboard(user.cookie, "POST", `/artifacts/${art.id}/versions/prune`, body);
		// Number(true) and Number([1]) are both 1, which would delete every old version.
		for (const body of [{ keep: true }, { keep: [1] }, { keep: "1" }, null, [], { keep: 1, expect: "3,2,1" }]) {
			expect((await prune(body)).status, JSON.stringify(body)).toBe(400);
		}
		for (const query of ["version=", "version=%20", "version=2.0", "keep=", "keep=-1", "keep=0x1"]) {
			expect((await dashboard(user.cookie, "GET", `/artifacts/${art.id}/versions/delete-estimate?${query}`)).status, query).toBe(400);
		}
		expect((await dashboard(user.cookie, "DELETE", `/artifacts/${art.id}/versions/%20`)).status).toBe(400);
		expect(await versionNumbers(art.id)).toEqual([4, 3, 2, 1]);
	});
});
