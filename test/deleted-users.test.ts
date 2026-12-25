import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { createArtifact } from "../src/server/artifacts.ts";
import { randomId } from "../src/server/crypto.ts";
import { ensureSchema, setMeta } from "../src/server/db.ts";
import worker from "../src/server/index.ts";

type Deletion = { userId: string; deletedAt: number; deletedBy: string };

beforeEach(async () => {
	await ensureSchema(env.DB);
	await env.DB.prepare(`DELETE FROM meta WHERE key LIKE 'identity_deleted%'`).run();
});

/** Answers like cubityfirst-auth's IdentityService: deleted after `since`, oldest first, up to `limit`. */
function provider(deletions: Deletion[]) {
	const calls: number[] = [];
	return {
		calls,
		async listDeletedUsers(since: number, limit = 100) {
			calls.push(since);
			return deletions
				.filter((d) => d.deletedAt > since)
				.sort((a, b) => a.deletedAt - b.deletedAt)
				.slice(0, limit);
		},
	};
}

async function runCron(identity: object, overrides: Partial<Env> = {}) {
	const ctx = createExecutionContext();
	const testEnv = { ...env, IDENTITY: identity, ...overrides } as unknown as Env;
	await worker.scheduled({ cron: "17 * * * *", scheduledTime: Date.now(), noRetry() {} } as ScheduledController, testEnv, ctx);
	await waitOnExecutionContext(ctx);
}

async function newUser() {
	const id = randomId(12);
	const sub = `sub-${id}`;
	const now = Date.now();
	await env.DB.prepare(`INSERT INTO users (id, sub, email, name, roles, created_at, last_login_at) VALUES (?, ?, ?, ?, '[]', ?, ?)`)
		.bind(id, sub, `${id}@example.test`, `User ${id}`, now, now)
		.run();
	const art = await createArtifact(env, id, { title: "Report", files: [{ path: "index.html", content: "<h1>hi</h1>" }], visibility: "link" });
	return { id, sub, artifactId: art.id };
}

const deletion = (userId: string, deletedAt: number): Deletion => ({ userId, deletedAt, deletedBy: "self" });
const exists = async (id: string) => (await env.DB.prepare(`SELECT 1 FROM users WHERE id = ?`).bind(id).first()) !== null;
const files = async (artifactId: string) => (await env.FILES.list({ prefix: `a/${artifactId}/` })).objects.length;

describe("accounts deleted at the identity provider", () => {
	it("deletes the account's data and nobody else's", async () => {
		const gone = await newUser();
		const stays = await newUser();
		await runCron(provider([deletion("never-signed-in-here", 1000), deletion(gone.sub, 2000)]));
		expect(await exists(gone.id)).toBe(false);
		expect(await files(gone.artifactId)).toBe(0);
		expect(await exists(stays.id)).toBe(true);
		expect(await files(stays.artifactId)).toBeGreaterThan(0);
	});

	it("catches up on deletions the old cursor had already passed", async () => {
		const gone = await newUser();
		await setMeta(env.DB, "identity_deleted_since", String(Date.now()));
		await runCron(provider([deletion(gone.sub, 1000)]));
		expect(await exists(gone.id)).toBe(false);
	});

	it("reads every page, including accounts deleted in the same millisecond", async () => {
		const [a, b, c] = [await newUser(), await newUser(), await newUser()];
		const others = Array.from({ length: 99 }, (_, i) => deletion(`other-${i}`, 1000 + i));
		// The first page ends between a and b.
		await runCron(provider([...others, deletion(a.sub, 5000), deletion(b.sub, 5000), deletion(c.sub, 6000)]));
		for (const user of [a, b, c]) expect(await exists(user.id)).toBe(false);
	});

	it("picks up where it left off", async () => {
		const identity = provider([deletion("someone", 5000)]);
		await runCron(identity);
		await runCron(identity);
		expect(identity.calls).toEqual([-1, 4999]);
	});

	it("tries a failed deletion again on the next run", async () => {
		const gone = await newUser();
		const identity = provider([deletion(gone.sub, 1000)]);
		const FILES = { list: () => Promise.reject(new Error("R2 is down")) } as unknown as R2Bucket;
		await runCron(identity, { FILES }).catch(() => {});
		expect(await exists(gone.id)).toBe(true);
		await runCron(identity);
		expect(await exists(gone.id)).toBe(false);
	});
});
