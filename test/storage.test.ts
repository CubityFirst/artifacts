import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
	createArtifact,
	deleteFromTrash,
	formatStorage,
	type StorageUsage,
	trashArtifact,
	updateArtifact,
} from "../src/server/artifacts.ts";
import { sessionCookieName } from "../src/server/auth.ts";
import { randomId, sha256Hex } from "../src/server/crypto.ts";
import { ensureSchema } from "../src/server/db.ts";
import worker from "../src/server/index.ts";
import { createToken } from "../src/server/tokens.ts";

const DAY = 24 * 60 * 60 * 1000;
const GB = 1024 ** 3;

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

/**
 * The same bindings with a different storage limit. A proxy rather than Object.create(env): `env` is itself a
 * proxy, so assigning to an object that inherits from it writes through to the shared bindings.
 */
const withLimit = (gb: string): Env =>
	new Proxy(env, { get: (target, key) => (key === "STORAGE_LIMIT_GB" ? gb : Reflect.get(target, key)) });

async function call(request: Request, bindings: Env = env) {
	const ctx = createExecutionContext();
	const res = await worker.fetch(request as Parameters<typeof worker.fetch>[0], bindings, ctx);
	await waitOnExecutionContext(ctx);
	return res;
}

function storage(cookie: string | null, bindings: Env = env) {
	const headers: Record<string, string> = { origin: env.APP_ORIGIN };
	if (cookie) headers.cookie = `${sessionCookieName(env)}=${cookie}`;
	return call(new Request(`${env.APP_ORIGIN}/api/storage`, { headers }), bindings);
}

async function usage(cookie: string, bindings: Env = env) {
	const res = await storage(cookie, bindings);
	expect(res.status).toBe(200);
	return (await res.json()) as StorageUsage;
}

const text = (n: number, ch = "a") => ch.repeat(n);

describe("GET /api/storage", () => {
	it("needs a signed-in session", async () => {
		expect((await storage(null)).status).toBe(401);
	});

	it("starts at zero, with the configured limit", async () => {
		const user = await newUser();
		expect(await usage(user.cookie)).toEqual({ used_bytes: 0, live_bytes: 0, trash_bytes: 0, limit_bytes: 10 * GB });
	});

	it("counts old versions, and splits live artifacts from trash", async () => {
		const user = await newUser();
		const kept = await createArtifact(env, user.id, { files: [{ path: "a.txt", content: text(1000) }] });
		// A second version adds its new file; the first version's file still counts.
		await updateArtifact(env, user.id, kept.id, { files: [{ path: "a.txt", content: text(400, "b") }] });
		const trashed = await createArtifact(env, user.id, { files: [{ path: "t.txt", content: text(300, "t") }] });
		await trashArtifact(env, user.id, trashed.id);

		expect(await usage(user.cookie)).toMatchObject({ used_bytes: 1700, live_bytes: 1400, trash_bytes: 300 });

		// Deleting it from the trash for good frees its share.
		await deleteFromTrash(env, user.id, trashed.id);
		expect(await usage(user.cookie)).toMatchObject({ used_bytes: 1400, live_bytes: 1400, trash_bytes: 0 });
	});

	it("only counts the signed-in account", async () => {
		const user = await newUser();
		const other = await newUser();
		await createArtifact(env, other.id, { files: [{ path: "a.txt", content: text(5000) }] });
		expect((await usage(user.cookie)).used_bytes).toBe(0);
		expect((await usage(other.cookie)).used_bytes).toBe(5000);
	});

	it("reports no limit when STORAGE_LIMIT_GB is 0 or unset, and fractional limits exactly", async () => {
		const user = await newUser();
		expect((await usage(user.cookie, withLimit("0"))).limit_bytes).toBeNull();
		expect((await usage(user.cookie, withLimit(""))).limit_bytes).toBeNull();
		expect((await usage(user.cookie, withLimit("0.5"))).limit_bytes).toBe(GB / 2);
	});
});

describe("the storage limit error", () => {
	const tiny = withLimit("0.000002"); // 2147 bytes

	it("says how much is used and how much the change needs", async () => {
		const user = await newUser();
		await createArtifact(tiny, user.id, { files: [{ path: "a.txt", content: text(1500) }] });
		const err = await createArtifact(tiny, user.id, { files: [{ path: "b.txt", content: text(1000, "b") }] }).catch((e: unknown) => e);
		expect(err).toMatchObject({ status: 413 });
		const message = (err as Error).message;
		expect(message).toContain("uses 1.5 KB of its 2.1 KB, counting old versions and trash");
		// What has to be freed, so two rounded figures can't look like enough.
		expect(message).toContain("this change adds at least 1000 B, so free at least 353 B before trying again");
		expect(message).toContain("keep counting until they are deleted for good");
		expect(message).toContain("delete old versions (on an artifact's Versions tab) or artifacts you no longer need, and then empty the trash");
		// Nothing is in the trash, so it doesn't point there as if that would help.
		expect(message).not.toContain("/trash");
	});

	it("counts the overage of an account already over its limit in what has to be freed", async () => {
		const user = await newUser();
		await createArtifact(withLimit("0"), user.id, { files: [{ path: "a.txt", content: text(1500) }] });
		// The limit is lowered below what the account already holds: 0.000001 GB is 1073.7 bytes.
		const err = await createArtifact(withLimit("0.000001"), user.id, { files: [{ path: "b.txt", content: text(100, "b") }] }).catch(
			(e: unknown) => e,
		);
		expect((err as Error).message).toContain("this change adds at least 100 B, so free at least 527 B before trying again");
	});

	it("rounds so that each \"at least\" stays true", async () => {
		const user = await newUser();
		// 0.00001 GB is 10737.4 bytes. Adding 21437 bytes (20.9 KB) means freeing 10700 bytes (10.4 KB).
		const err = await createArtifact(withLimit("0.00001"), user.id, { files: [{ path: "a.txt", content: text(21437) }] }).catch(
			(e: unknown) => e,
		);
		expect((err as Error).message).toContain("this change adds at least 20 KB, so free at least 11 KB before trying again");
	});

	it("points at the trash when emptying it would free space", async () => {
		const user = await newUser();
		const old = await createArtifact(tiny, user.id, { files: [{ path: "a.txt", content: text(1500) }] });
		await trashArtifact(tiny, user.id, old.id);
		const err = await createArtifact(tiny, user.id, { files: [{ path: "b.txt", content: text(1000, "b") }] }).catch((e: unknown) => e);
		expect((err as Error).message).toContain(`1.5 KB of that is in the trash: emptying it at ${env.APP_ORIGIN}/trash frees that space`);
	});

	it("reaches upload clients as the API's error", async () => {
		const user = await newUser();
		await createArtifact(tiny, user.id, { files: [{ path: "a.txt", content: text(1500) }] });
		const { token } = await createToken(env, user.id, "cli");
		const form = new FormData();
		form.append("file", new Blob([text(1000, "c")]), "c.txt");
		const res = await call(
			new Request(`${env.APP_ORIGIN}/v1/artifacts`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: form }),
			tiny,
		);
		expect(res.status).toBe(413);
		expect(((await res.json()) as { error: string }).error).toMatch(/^Storage limit reached: this account uses 1\.5 KB of its 2\.1 KB/);
	});
});

describe("formatStorage", () => {
	it("keeps sizes short, in the same units as the limit", () => {
		expect(formatStorage(0)).toBe("0 B");
		expect(formatStorage(1023)).toBe("1023 B");
		expect(formatStorage(1536)).toBe("1.5 KB");
		expect(formatStorage(120 * 1024 * 1024)).toBe("120 MB");
		expect(formatStorage(10 * GB)).toBe("10 GB");
		expect(formatStorage(3.24 * GB)).toBe("3.2 GB");
		// Rounding up to 1024 moves to the next unit.
		expect(formatStorage(1023.6)).toBe("1 KB");
		expect(formatStorage(1024 * 1024 - 1)).toBe("1 MB");
		expect(formatStorage(GB - 1)).toBe("1 GB");
		expect(formatStorage(9.96 * 1024)).toBe("10 KB");
		// Rounded to the nearest, 10.4 KB would read as "10 KB"; a minimum to free rounds up instead.
		expect(formatStorage(10700)).toBe("10 KB");
		expect(formatStorage(10700, "up")).toBe("11 KB");
		expect(formatStorage(1023.1 * 1024, "up")).toBe("1 MB");
		expect(formatStorage(21437, "down")).toBe("20 KB");
		expect(formatStorage(9.99 * 1024, "down")).toBe("9.9 KB");
	});
});
