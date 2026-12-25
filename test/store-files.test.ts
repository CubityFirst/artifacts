import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type ArtifactRow, createArtifact, type FileInput, updateArtifact } from "../src/server/artifacts.ts";
import { randomId } from "../src/server/crypto.ts";
import { ensureSchema } from "../src/server/db.ts";

const MB = 1024 * 1024;

beforeAll(() => ensureSchema(env.DB));
afterEach(() => vi.unstubAllGlobals());

async function newUser() {
	const id = randomId(12);
	const now = Date.now();
	await env.DB.prepare(`INSERT INTO users (id, sub, email, name, roles, created_at, last_login_at) VALUES (?, ?, ?, ?, '[]', ?, ?)`)
		.bind(id, `sub-${id}`, `${id}@example.test`, `User ${id}`, now, now)
		.run();
	return id;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The test bindings with an R2 bucket that records its puts and runs `before` (a delay, a failure) ahead of each. */
function watchPuts(before: (n: number) => Promise<void> = () => sleep(10), limitGb?: string) {
	const seen = { keys: [] as string[], running: 0, peak: 0, bytes: 0, peakBytes: 0 };
	const put = async (...args: Parameters<R2Bucket["put"]>) => {
		const size = (args[1] as Uint8Array).byteLength;
		const n = seen.keys.push(args[0]);
		seen.peak = Math.max(seen.peak, ++seen.running);
		seen.peakBytes = Math.max(seen.peakBytes, (seen.bytes += size));
		try {
			await before(n);
			return await env.FILES.put(...args);
		} finally {
			seen.running--;
			seen.bytes -= size;
		}
	};
	const files = new Proxy(env.FILES, {
		get(target, prop) {
			if (prop === "put") return put;
			const value = Reflect.get(target, prop);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const bindings: Env = new Proxy(env, {
		get: (target, key) =>
			key === "FILES" ? files : key === "STORAGE_LIMIT_GB" && limitGb !== undefined ? limitGb : Reflect.get(target, key),
	});
	return { bindings, seen };
}

/** Put number `failing` fails at once, while the ones around it are still being written. */
const failOn = (failing: number) => async (n: number) => {
	if (n === failing) throw new Error(`put ${n} failed`);
	await sleep(40);
};

const site = (n: number): FileInput[] => Array.from({ length: n }, (_, i) => ({ path: `f${i}.txt`, content: `file ${i}` }));

async function objects(artifactId: string) {
	return (await env.FILES.list({ prefix: `a/${artifactId}/` })).objects.map((o) => o.key).sort();
}

const artifactIdOf = (key: string) => key.split("/")[1]!;
const row = (id: string) => env.DB.prepare(`SELECT * FROM artifacts WHERE id = ?`).bind(id).first<ArtifactRow>();
const count = async (sql: string, id: string) => (await env.DB.prepare(sql).bind(id).first<{ n: number }>())!.n;

/** Nothing of a failed create is left. Waits first, so a write that outlived the request would show up. */
async function expectNothingStored(user: string, keys: string[]) {
	await sleep(80);
	for (const id of new Set(keys.map(artifactIdOf))) expect(await objects(id)).toEqual([]);
	expect(await count(`SELECT COUNT(*) AS n FROM artifacts WHERE user_id = ?`, user)).toBe(0);
}

describe("storing an upload's files", () => {
	it("writes at most 4 at once, and stores every file", async () => {
		const { bindings, seen } = watchPuts();
		const art = await createArtifact(bindings, await newUser(), { files: site(20) });
		expect(seen.peak).toBe(4);
		expect(seen.keys).toHaveLength(20);
		expect(await objects(art.id)).toEqual([...seen.keys].sort());
		expect(art).toMatchObject({ file_count: 20, entry: "f0.txt" });
	});

	it("stores and counts identical files in one upload once", async () => {
		const user = await newUser();
		const { bindings, seen } = watchPuts();
		const same = (paths: string[], content: string) => paths.map((path) => ({ path, content }));
		const art = await createArtifact(bindings, user, { files: same(["a.txt", "b.txt", "c.txt"], "x".repeat(100)) });
		expect(seen.keys).toHaveLength(1);
		expect(art).toMatchObject({ stored_bytes: 100, size_bytes: 300, file_count: 3 });

		const next = await updateArtifact(bindings, user, art.id, {
			files: [...same(["d.txt", "e.txt"], "y".repeat(50)), ...same(["f.txt"], "x".repeat(100))],
		});
		expect(seen.keys).toHaveLength(2);
		expect(next).toMatchObject({ stored_bytes: 150, file_count: 6 });
	});
});

describe("a write that fails part-way", () => {
	it("leaves nothing behind when creating, and starts no more writes", async () => {
		const user = await newUser();
		const { bindings, seen } = watchPuts(failOn(3));
		await expect(createArtifact(bindings, user, { files: site(20) })).rejects.toThrow("put 3 failed");
		expect(seen.running).toBe(0);
		expect(seen.keys.length).toBeLessThanOrEqual(4);
		await expectNothingStored(user, seen.keys);
	});

	it("leaves the artifact as it was when updating", async () => {
		const user = await newUser();
		const art = await createArtifact(env, user, { files: [{ path: "index.html", content: "v1" }] });
		const before = { row: await row(art.id), objects: await objects(art.id) };
		const { bindings, seen } = watchPuts(failOn(3));
		await expect(updateArtifact(bindings, user, art.id, { files: site(20) })).rejects.toThrow("put 3 failed");
		expect(seen.running).toBe(0);
		await sleep(80);
		expect(await objects(art.id)).toEqual(before.objects);
		expect(await row(art.id)).toEqual(before.row);
		expect(await count(`SELECT COUNT(*) AS n FROM artifact_versions WHERE artifact_id = ?`, art.id)).toBe(1);
		// The write lock is free again.
		expect((await updateArtifact(env, user, art.id, { files: site(2) })).current_version).toBe(2);
	});

	it("reports the earliest file's error when several fail", async () => {
		const { bindings } = watchPuts(async (n) => {
			await sleep(n === 1 ? 40 : 5);
			throw new Error(`put ${n} failed`);
		});
		await expect(createArtifact(bindings, await newUser(), { files: site(4) })).rejects.toThrow("put 1 failed");
	});

	it("comes before a problem with a later file", async () => {
		const { bindings } = watchPuts(async () => {
			await sleep(20);
			throw new Error("put failed");
		});
		const files = [...site(1), { path: "same.txt", content: "a" }, { path: "same.txt", content: "b" }];
		await expect(createArtifact(bindings, await newUser(), { files })).rejects.toThrow("put failed");
	});
});

describe("a file that is refused while others are being written", () => {
	it("gets the duplicate-path error, and nothing is left behind", async () => {
		const user = await newUser();
		const { bindings, seen } = watchPuts(() => sleep(40));
		const err = await createArtifact(bindings, user, { files: [...site(2), { path: "./f0.txt", content: "again" }] }).catch((e: unknown) => e);
		expect(err).toMatchObject({ status: 400, message: 'Duplicate path "f0.txt"' });
		expect(seen.keys).toHaveLength(2);
		await expectNothingStored(user, seen.keys);
	});

	it("gets the storage limit error, counting the files before it", async () => {
		const user = await newUser();
		const { bindings, seen } = watchPuts(() => sleep(40), "0.000002"); // 2147 bytes
		const files = ["a", "b", "c"].map((ch) => ({ path: `${ch}.txt`, content: ch.repeat(1000) }));
		const err = await createArtifact(bindings, user, { files }).catch((e: unknown) => e);
		expect(err).toMatchObject({ status: 413 });
		expect((err as Error).message).toContain("this change adds at least 2.9 KB, so free at least 853 B before trying again");
		expect(seen.keys).toHaveLength(2);
		await expectNothingStored(user, seen.keys);
	});
});

describe("memory held by running writes", () => {
	const big = (ch: string) => ch.repeat(5 * MB);

	it("stays within 16 MB for inline content", async () => {
		const { bindings, seen } = watchPuts(() => sleep(100));
		await createArtifact(bindings, await newUser(), { files: [..."abcde"].map((ch) => ({ path: `${ch}.txt`, content: big(ch) })) });
		expect(seen.peak).toBe(3);
		expect(seen.peakBytes).toBeLessThanOrEqual(16 * MB);
	});

	it("doesn't slow down uploads, whose bytes are in memory already", async () => {
		const { bindings, seen } = watchPuts(() => sleep(100));
		const files = [..."abcde"].map((ch) => ({ path: `${ch}.txt`, bytes: new TextEncoder().encode(big(ch)) as Uint8Array<ArrayBuffer> }));
		await createArtifact(bindings, await newUser(), { files });
		expect(seen.peak).toBe(4);
	});

	it("handles a file fetched from a URL on its own", async () => {
		const { bindings, seen } = watchPuts(() => sleep(20));
		const runningAtFetch: number[] = [];
		vi.stubGlobal("fetch", async (url: URL) => {
			runningAtFetch.push(seen.running);
			return new Response(`body of ${url}`);
		});
		const fetched = (n: number) => ({ path: `u${n}.txt`, url: `https://files.example.com/${n}` });
		const art = await createArtifact(bindings, await newUser(), { files: [...site(2), fetched(1), fetched(2)] });
		expect(runningAtFetch).toEqual([0, 0]);
		expect(seen.peak).toBe(2);
		expect(await objects(art.id)).toHaveLength(4);
	});
});
