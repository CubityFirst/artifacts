import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
	type ArtifactRow,
	createArtifact,
	editArtifactFile,
	getOwnedArtifact,
	listFiles,
	listVersions,
	pruneVersions,
	restoreVersion,
	trashArtifact,
	updateArtifact,
} from "../src/server/artifacts.ts";
import { randomId } from "../src/server/crypto.ts";
import { ensureSchema } from "../src/server/db.ts";
import { parseTags, TAG_LIMITS } from "../src/server/tags.ts";

beforeAll(() => ensureSchema(env.DB));

async function newUser() {
	const id = randomId(12);
	await env.DB.prepare(`INSERT INTO users (id, sub, created_at, last_login_at) VALUES (?, ?, 0, 0)`).bind(id, `sub-${id}`).run();
	return id;
}

/** The same bindings with some replaced. */
const withBindings = (over: Record<string, unknown>): Env =>
	new Proxy(env, { get: (target, key) => (key in over ? over[key as string] : Reflect.get(target, key)) });

const text = (n: number, ch: string) => ch.repeat(n);

/**
 * `env` whose database runs `beforeCommit` ahead of the batch that commits a version, and counts its round trips (a
 * batch is one) and waits (trips made at the same time are one).
 */
function watched(beforeCommit: () => Promise<unknown> = async () => {}, over: Record<string, unknown> = {}) {
	const raw = new WeakMap<object, D1PreparedStatement>();
	const commits = new WeakSet<object>();
	const seen = { trips: 0, waits: 0 };
	let running = 0;
	const trip = async <T>(run: () => Promise<T>): Promise<T> => {
		seen.trips++;
		if (running++ === 0) seen.waits++;
		try {
			// Long enough for trips meant to run together to overlap.
			await scheduler.wait(2);
			return await run();
		} finally {
			running--;
		}
	};
	const wrap = (statement: D1PreparedStatement, commit: boolean): D1PreparedStatement => {
		const proxy = new Proxy(statement, {
			get(target, prop) {
				const value = Reflect.get(target, prop);
				if (typeof value !== "function") return value;
				return (...args: unknown[]) => {
					if (prop === "bind") return wrap(value.apply(target, args), commit);
					return trip(() => value.apply(target, args));
				};
			},
		});
		raw.set(proxy, statement);
		if (commit) commits.add(proxy);
		return proxy;
	};
	const db = new Proxy(env.DB, {
		get(target, prop) {
			if (prop === "prepare") return (sql: string) => wrap(target.prepare(sql), sql.includes("INTO artifact_versions"));
			if (prop === "batch") {
				return (statements: D1PreparedStatement[]) =>
					trip(async () => {
						if (statements.some((s) => commits.has(s))) await beforeCommit();
						return target.batch(statements.map((s) => raw.get(s) ?? s));
					});
			}
			const value = Reflect.get(target, prop);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return { bindings: withBindings({ DB: db, ...over }), seen };
}

const lockHolder = async (id: string) =>
	(await env.DB.prepare(`SELECT holder FROM artifact_write_locks WHERE artifact_id = ?`).bind(id).first<{ holder: string }>())?.holder;

/** Everything a failed change must leave as it was. */
async function snapshot(userId: string, id: string) {
	const guards = await env.DB.prepare(
		`SELECT (SELECT COUNT(*) FROM storage_guard) + (SELECT COUNT(*) FROM tag_guard) + (SELECT COUNT(*) FROM write_lock_guard) AS n`,
	).first<{ n: number }>();
	expect(guards!.n).toBe(0);
	// A lock left behind would refuse every change for the next 15 minutes.
	expect(await lockHolder(id)).toBeUndefined();
	const art = await getOwnedArtifact(env, userId, id);
	return {
		art,
		versions: await listVersions(env, id),
		files: await listFiles(env, id, art.current_version),
		blobs: (await env.FILES.list({ prefix: `a/${id}/` })).objects.map((o) => o.key),
	};
}

describe("the row a change returns", () => {
	// The storage check adds statements around the read-back, and tags add more before it, so try every mix.
	for (const [limit, bindings] of [
		["a storage limit", env],
		["no storage limit", withBindings({ STORAGE_LIMIT_GB: "0" })],
	] as const) {
		for (const tags of [undefined, ["Zeta", "alpha"]]) {
			it(`matches a fresh read, with ${limit} and ${tags ? "tags" : "no tags"}`, async () => {
				const user = await newUser();
				const check = async (row: ArtifactRow, want: { version: number; stored: number; tags: string[] }) => {
					expect(row).toEqual(await getOwnedArtifact(env, user, row.id));
					expect(row).toMatchObject({ current_version: want.version, stored_bytes: want.stored });
					expect(parseTags(row.tags_json)).toEqual(want.tags);
					expect(row.updated_at).toBe((await listVersions(env, row.id))[0]!.created_at);
				};
				const old = tags ? ["alpha", "Zeta"] : [];
				const v1 = await createArtifact(bindings, user, { files: [{ path: "a.txt", content: text(100, "a") }], tags });
				await check(v1, { version: 1, stored: 100, tags: old });

				const v2 = await updateArtifact(bindings, user, v1.id, {
					title: "Renamed",
					files: [{ path: "b.txt", content: text(50, "b") }],
					tags: tags && ["beta"],
				});
				const now = tags ? ["beta"] : [];
				await check(v2, { version: 2, stored: 150, tags: now });
				expect(v2.title).toBe("Renamed");

				const v3 = await editArtifactFile(bindings, user, v1.id, "b.txt", [{ old_str: text(50, "b"), new_str: text(30, "c") }], {});
				await check(v3, { version: 3, stored: 180, tags: now });

				// Reuses stored files, so it adds no bytes.
				await check(await restoreVersion(bindings, user, v1.id, 1), { version: 4, stored: 180, tags: now });
			});
		}
	}
});

describe("reads before a change", () => {
	it("updates keep, delete and replace the right files, with and without uploads", async () => {
		const user = await newUser();
		const art = await createArtifact(env, user, {
			files: ["a", "b", "c"].map((n) => ({ path: `${n}.txt`, content: n })),
		});
		const paths = async (row: ArtifactRow) => (await listFiles(env, art.id, row.current_version)).map((f) => f.path);

		expect(await paths(await updateArtifact(env, user, art.id, { delete_paths: ["a.txt"] }))).toEqual(["b.txt", "c.txt"]);
		const both = await updateArtifact(env, user, art.id, { files: [{ path: "d.txt", content: "d" }], delete_paths: ["b.txt"] });
		expect(await paths(both)).toEqual(["c.txt", "d.txt"]);
		const replaced = await updateArtifact(env, user, art.id, { files: [{ path: "e.txt", content: "e" }], replace_all: true });
		expect(await paths(replaced)).toEqual(["e.txt"]);
		await expect(updateArtifact(env, user, art.id, { delete_paths: ["nope.txt"] })).rejects.toMatchObject({
			status: 400,
			message: 'Cannot delete "nope.txt": no such file',
		});
	});

	it("only make the round trips they need", async () => {
		const user = await newUser();
		const trips = async (run: (bindings: Env) => Promise<unknown>) => {
			const { bindings, seen } = watched();
			await run(bindings);
			return [seen.trips, seen.waits];
		};
		const a = { path: "a.txt", content: "one" };
		const b = { path: "b.txt", content: "b" };
		expect(await trips((e) => createArtifact(e, user, { files: [a] }))).toEqual([2, 2]);
		const { id } = await createArtifact(env, user, { files: [a, b] });
		// Each is [trips, waits]. Taking the lock reads the artifact, and the commit releases it: 2 of each count below.
		expect(await trips((e) => updateArtifact(e, user, id, { files: [{ ...a, content: "two" }] }))).toEqual([5, 3]);
		expect(await trips((e) => updateArtifact(e, user, id, { files: [{ ...a, content: "3" }, b], replace_all: true }))).toEqual([4, 3]);
		// Without files, the artifact is read first to see whether anything needs a new version.
		expect(await trips((e) => updateArtifact(e, user, id, { entry: "b.txt", files: [] }))).toEqual([4, 4]);
		expect(await trips((e) => updateArtifact(e, user, id, { title: "New" }))).toEqual([3, 3]);
		expect(await trips((e) => editArtifactFile(e, user, id, "a.txt", [{ old_str: "3", new_str: "4" }], {}))).toEqual([5, 4]);
		// An edit that doesn't apply stops after reading the file list, and releases the lock itself.
		const missing = (e: Env) => editArtifactFile(e, user, id, "a.txt", [{ old_str: "x", new_str: "y" }], {});
		expect(await trips((e) => expect(missing(e)).rejects.toThrow("Edit 1: old_str not found in a.txt"))).toEqual([3, 3]);
		expect(await trips((e) => restoreVersion(e, user, id, 1))).toEqual([4, 3]);
	});

	it("restoring a missing version is a 404 that changes nothing", async () => {
		const user = await newUser();
		const { id } = await createArtifact(env, user, { files: [{ path: "a.txt", content: "a" }] });
		const before = await snapshot(user, id);
		await expect(restoreVersion(env, user, id, 7)).rejects.toMatchObject({ status: 404, message: "Version 7 not found" });
		expect(await snapshot(user, id)).toEqual(before);
	});
});

describe("who may take the lock", () => {
	const file = { path: "a.txt", content: "new" };
	const edit = [{ old_str: "a", new_str: "b" }];
	const changes: Record<string, (user: string, id: string) => Promise<unknown>> = {
		update: (user, id) => updateArtifact(env, user, id, { files: [file] }),
		"entry change": (user, id) => updateArtifact(env, user, id, { entry: "b.txt" }),
		edit: (user, id) => editArtifactFile(env, user, id, "a.txt", edit, {}),
		restore: (user, id) => restoreVersion(env, user, id, 1),
		"delete of a version": (user, id) => pruneVersions(env, user, id, { version: 1 }),
	};
	const newArtifact = async (user: string) =>
		(await createArtifact(env, user, { files: [{ path: "a.txt", content: "a" }, { path: "b.txt", content: "b" }] })).id;
	const hold = (id: string, expiresAt: number) =>
		env.DB.prepare(`INSERT INTO artifact_write_locks (artifact_id, holder, expires_at) VALUES (?, 'someone-else', ?)`).bind(id, expiresAt).run();

	for (const [name, change] of Object.entries(changes)) {
		it(`${name}: nobody but the owner of a live artifact can add, replace or expire its lock`, async () => {
			const owner = await newUser();
			const stranger = await newUser();
			const theirs = await newArtifact(owner);
			const trashed = await newArtifact(owner);
			await trashArtifact(env, owner, trashed);
			for (const [user, id] of [[stranger, theirs], [owner, trashed]] as const) {
				const notFound = { status: 404, message: `Artifact ${id} not found` };
				await expect(change(user, id)).rejects.toMatchObject(notFound);
				expect(await lockHolder(id)).toBeUndefined();
				// An expired lock is free to take, but only for the owner. A running one doesn't turn the 404 into a 409.
				for (const expiresAt of [1, Date.now() + 60_000]) {
					await hold(id, expiresAt);
					await expect(change(user, id)).rejects.toMatchObject(notFound);
					expect(await lockHolder(id)).toBe("someone-else");
					await env.DB.prepare(`DELETE FROM artifact_write_locks WHERE artifact_id = ?`).bind(id).run();
				}
			}
		});
	}

	it("answers not found, then bad input, then a change in progress", async () => {
		const owner = await newUser();
		const stranger = await newUser();
		const id = await newArtifact(owner);
		await hold(id, Date.now() + 60_000);
		const badInput: [string, (user: string) => Promise<unknown>][] = [
			["path", (user) => updateArtifact(env, user, id, { files: [file], entry: "../x" })],
			["path", (user) => updateArtifact(env, user, id, { entry: "../x" })],
			["Tag", (user) => updateArtifact(env, user, id, { files: [file], tags: ["a,b"] })],
			["Tag", (user) => updateArtifact(env, user, id, { tags: ["a,b"] })],
			// The entry is checked before the tags.
			["path", (user) => updateArtifact(env, user, id, { files: [file], entry: "../x", tags: ["a,b"] })],
			["path", (user) => editArtifactFile(env, user, id, "../x", edit, {})],
		];
		for (const [message, change] of badInput) {
			await expect(change(stranger)).rejects.toMatchObject({ status: 404, message: `Artifact ${id} not found` });
			await expect(change(owner)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(new RegExp(message, "i")) });
		}
		const busy = { status: 409, message: "Another change to this artifact is in progress; try again in a moment" };
		for (const change of Object.values(changes)) await expect(change(owner, id)).rejects.toMatchObject(busy);
		// A path inside the change is only looked at once it holds the lock.
		await expect(updateArtifact(env, owner, id, { files: [{ ...file, path: "../x" }] })).rejects.toMatchObject(busy);
		expect(await lockHolder(id)).toBe("someone-else");
	});
});

describe("a change that fails when it commits", () => {
	const upload = { files: [{ path: "b.txt", content: text(1000, "b") }] };

	it("over the storage limit: 413, nothing committed", async () => {
		const user = await newUser();
		const art = await createArtifact(env, user, { files: [{ path: "a.txt", content: text(1000, "a") }] });
		const before = await snapshot(user, art.id);
		// Another upload lands between the early check and the commit, so only the check in the transaction can refuse.
		const fill = () => env.DB.prepare(`UPDATE artifacts SET stored_bytes = 2000 WHERE id = ?`).bind(art.id).run();
		const tiny = watched(fill, { STORAGE_LIMIT_GB: "0.000002" }).bindings; // 2147 bytes
		const full = { status: 413, message: expect.stringContaining("Storage limit reached") };
		const reset = () => env.DB.prepare(`UPDATE artifacts SET stored_bytes = 1000 WHERE id = ?`).bind(art.id).run();

		await expect(updateArtifact(tiny, user, art.id, upload)).rejects.toMatchObject(full);
		await reset();
		const edit = [{ old_str: text(1000, "a"), new_str: text(900, "c") }];
		await expect(editArtifactFile(tiny, user, art.id, "a.txt", edit, {})).rejects.toMatchObject(full);
		await reset();
		await expect(createArtifact(tiny, user, upload)).rejects.toMatchObject(full);
		await reset();

		expect(await snapshot(user, art.id)).toEqual(before);
		const count = await env.DB.prepare(`SELECT COUNT(*) AS n FROM artifacts WHERE user_id = ?`).bind(user).first<{ n: number }>();
		expect(count!.n).toBe(1);
	});

	it("over the tag limit: 400, nothing committed", async () => {
		const user = await newUser();
		const art = await createArtifact(env, user, { files: [{ path: "a.txt", content: "a" }], tags: ["kept"] });
		const other = await createArtifact(env, user, { files: [{ path: "a.txt", content: "a" }], tags: ["kept"] });
		await env.DB.batch(
			Array.from({ length: TAG_LIMITS.perAccount - 1 }, (_, i) => [
				env.DB.prepare(`INSERT INTO tags (id, user_id, name, created_at) VALUES (?, ?, ?, 0)`).bind(`${user}-${i}`, user, `fill-${i}`),
				env.DB.prepare(`INSERT INTO artifact_tags (artifact_id, tag_id) VALUES (?, ?)`).bind(other.id, `${user}-${i}`),
			]).flat(),
		);
		const before = await snapshot(user, art.id);
		const full = { status: 400, message: expect.stringContaining(`reached its ${TAG_LIMITS.perAccount} tags`) };
		await expect(updateArtifact(env, user, art.id, { ...upload, tags: ["new"] })).rejects.toMatchObject(full);
		await expect(createArtifact(env, user, { ...upload, tags: ["new"] })).rejects.toMatchObject(full);
		expect(await snapshot(user, art.id)).toEqual(before);
		const count = await env.DB.prepare(`SELECT COUNT(*) AS n FROM artifacts WHERE user_id = ?`).bind(user).first<{ n: number }>();
		expect(count!.n).toBe(2);
	});

	it("after losing its lock: 409, nothing committed", async () => {
		const user = await newUser();
		const { id } = await createArtifact(env, user, { files: [{ path: "a.txt", content: "a" }] });
		await updateArtifact(env, user, id, { files: [{ path: "a.txt", content: "a2" }] });
		const versions = await listVersions(env, id);
		const row = await getOwnedArtifact(env, user, id);
		const expired = () =>
			watched(() => env.DB.prepare(`UPDATE artifact_write_locks SET expires_at = 0 WHERE artifact_id = ?`).bind(id).run()).bindings;
		const lost = { status: 409, message: "This change took too long and another change to the artifact started; try again" };
		await expect(updateArtifact(expired(), user, id, { ...upload, tags: ["new"] })).rejects.toMatchObject(lost);
		await expect(editArtifactFile(expired(), user, id, "a.txt", [{ old_str: "a2", new_str: "a3" }], {})).rejects.toMatchObject(lost);
		await expect(restoreVersion(expired(), user, id, 1)).rejects.toMatchObject(lost);
		// Uploaded files may stay behind (deleting them needs the lock), but no row changes.
		expect(await getOwnedArtifact(env, user, id)).toEqual(row);
		expect(await listVersions(env, id)).toEqual(versions);
	});
});
