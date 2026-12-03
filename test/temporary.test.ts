import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
	type ArtifactRow,
	createArtifact,
	restoreFromTrash,
	setSharing,
	trashArtifact,
	trashExpired,
} from "../src/server/artifacts.ts";
import { randomId } from "../src/server/crypto.ts";
import { ensureSchema } from "../src/server/db.ts";
import worker from "../src/server/index.ts";
import { createToken } from "../src/server/tokens.ts";

const DAY = 24 * 60 * 60 * 1000;

beforeAll(() => ensureSchema(env.DB));

async function newUser() {
	const id = randomId(12);
	const now = Date.now();
	await env.DB.prepare(
		`INSERT INTO users (id, sub, email, name, roles, created_at, last_login_at) VALUES (?, ?, ?, ?, '[]', ?, ?)`,
	)
		.bind(id, `sub-${id}`, `${id}@example.test`, `User ${id}`, now, now)
		.run();
	return id;
}

function publish(userId: string, extra: Partial<Parameters<typeof createArtifact>[2]> = {}) {
	return createArtifact(env, userId, {
		title: "Bundle",
		files: [{ path: "bundle.zip", content: "UEsDBA==", encoding: "base64" }],
		...extra,
	});
}

async function row(id: string) {
	return (await env.DB.prepare(`SELECT * FROM artifacts WHERE id = ?`).bind(id).first<ArtifactRow>())!;
}

async function expire(id: string, at = Date.now() - 1000) {
	await env.DB.prepare(`UPDATE artifacts SET expires_at = ? WHERE id = ?`).bind(at, id).run();
}

async function call(request: Request) {
	const ctx = createExecutionContext();
	const res = await worker.fetch(request as Parameters<typeof worker.fetch>[0], env, ctx);
	await waitOnExecutionContext(ctx);
	return res;
}

describe("publishing a temporary artifact", () => {
	it("defaults to a link that expires in 7 days and is marked for deletion", async () => {
		const user = await newUser();
		const before = Date.now();
		const art = await publish(user, { temporary: true });
		expect(art.visibility).toBe("link");
		expect(art.delete_on_expiry).toBe(1);
		expect(art.expires_at! - before).toBeGreaterThanOrEqual(7 * DAY);
		expect(art.expires_at! - before).toBeLessThan(7 * DAY + 60_000);
	});

	it("takes a custom expiry, and an explicit visibility wins over the link default", async () => {
		const user = await newUser();
		const art = await publish(user, { temporary: true, expires_in_days: 1, visibility: "password", password: "long-enough-pw" });
		expect(art.visibility).toBe("password");
		expect(Math.abs(art.expires_at! - (Date.now() + DAY))).toBeLessThan(60_000);
	});

	it("expires_in_days alone sets a link expiry but keeps the artifact", async () => {
		const user = await newUser();
		const art = await publish(user, { expires_in_days: 3, visibility: "link" });
		expect(art.expires_at).not.toBeNull();
		expect(art.delete_on_expiry).toBe(0);
	});

	it("rejects bad expiries before storing anything", async () => {
		const user = await newUser();
		for (const days of [0, -1, 366, Number.NaN]) {
			await expect(publish(user, { temporary: true, expires_in_days: days })).rejects.toMatchObject({ status: 400 });
		}
		const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM artifacts WHERE user_id = ?`).bind(user).first<{ n: number }>();
		expect(n!.n).toBe(0);
	});
});

describe("the expiry sweep", () => {
	it("trashes expired temporary artifacts only, revoking their links", async () => {
		const user = await newUser();
		const temp = await publish(user, { temporary: true });
		const notYet = await publish(user, { temporary: true });
		const kept = await publish(user, { expires_in_days: 1, visibility: "link" });
		await expire(temp.id);
		await expire(kept.id);

		expect(await trashExpired(env)).toBeGreaterThanOrEqual(1);
		const t = await row(temp.id);
		expect(t.deleted_at).not.toBeNull();
		expect(t.visibility).toBe("private");
		expect(t.share_epoch).toBe(temp.share_epoch + 1);
		expect(t.delete_on_expiry).toBe(0);
		expect((await row(notYet.id)).deleted_at).toBeNull();
		expect((await row(kept.id)).deleted_at).toBeNull();
	});

	it("runs from the hourly cron", async () => {
		const user = await newUser();
		const temp = await publish(user, { temporary: true });
		await expire(temp.id);
		const ctx = createExecutionContext();
		await worker.scheduled!({ cron: "0 * * * *", scheduledTime: Date.now(), noRetry() {} }, env, ctx);
		await waitOnExecutionContext(ctx);
		expect((await row(temp.id)).deleted_at).not.toBeNull();
	});

	it("a restored one stays restored", async () => {
		const user = await newUser();
		const temp = await publish(user, { temporary: true });
		await expire(temp.id);
		await trashExpired(env);
		await restoreFromTrash(env, user, temp.id);
		await trashExpired(env);
		expect((await row(temp.id)).deleted_at).toBeNull();
	});

	it("restoring a hand-trashed temporary artifact keeps its timer if it hasn't run out", async () => {
		const user = await newUser();
		const live = await publish(user, { temporary: true });
		const lapsed = await publish(user, { temporary: true });
		await trashArtifact(env, user, live.id);
		await trashArtifact(env, user, lapsed.id);
		await expire(lapsed.id);
		expect((await restoreFromTrash(env, user, live.id)).delete_on_expiry).toBe(1);
		expect((await restoreFromTrash(env, user, lapsed.id)).delete_on_expiry).toBe(0);
	});
});

describe("changing it afterwards", () => {
	it("removing the expiry keeps the artifact", async () => {
		const user = await newUser();
		const temp = await publish(user, { temporary: true });
		const after = await setSharing(env, user, temp.id, { expires_at: null });
		expect(after.delete_on_expiry).toBe(0);
	});

	it("can turn deletion off and on, but only with an expiry", async () => {
		const user = await newUser();
		const temp = await publish(user, { temporary: true });
		expect((await setSharing(env, user, temp.id, { delete_on_expiry: false })).delete_on_expiry).toBe(0);
		expect((await setSharing(env, user, temp.id, { delete_on_expiry: true })).delete_on_expiry).toBe(1);
		const plain = await publish(user, { visibility: "link" });
		await expect(setSharing(env, user, plain.id, { delete_on_expiry: true })).rejects.toMatchObject({ status: 400 });
	});

	it("making it private keeps it temporary", async () => {
		const user = await newUser();
		const temp = await publish(user, { temporary: true });
		const after = await setSharing(env, user, temp.id, { visibility: "private" });
		expect(after.delete_on_expiry).toBe(1);
		expect(after.expires_at).toBe(temp.expires_at);
	});
});

describe("entry points", () => {
	it("the upload API takes temporary and expires_in_days", async () => {
		const user = await newUser();
		const { token } = await createToken(env, user, "cli");
		const form = new FormData();
		form.append("file", new Blob(["zip"]), "out.zip");
		form.append("temporary", "true");
		form.append("expires_in_days", "2");
		const res = await call(
			new Request(`${env.APP_ORIGIN}/v1/artifacts`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: form }),
		);
		expect(res.status).toBe(201);
		const art = (await res.json()) as { visibility: string; delete_on_expiry: boolean; expires_at: number; url: string };
		expect(art.visibility).toBe("link");
		expect(art.delete_on_expiry).toBe(true);
		expect(Math.abs(art.expires_at - (Date.now() + 2 * DAY))).toBeLessThan(60_000);
		expect(art.url).toBeTruthy();
	});

	it("the upload API rejects a non-numeric expiry", async () => {
		const user = await newUser();
		const { token } = await createToken(env, user, "cli");
		const form = new FormData();
		form.append("file", new Blob(["zip"]), "out.zip");
		form.append("expires_in_days", "soon");
		const res = await call(
			new Request(`${env.APP_ORIGIN}/v1/artifacts`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: form }),
		);
		expect(res.status).toBe(400);
	});

	it("MCP publish_artifact takes temporary", async () => {
		const user = await newUser();
		const { token } = await createToken(env, user, "agent");
		const res = await call(
			new Request(`${env.APP_ORIGIN}/mcp`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${token}`,
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: {
						name: "publish_artifact",
						arguments: { title: "Build", temporary: true, files: [{ path: "build.zip", content: "UEsDBA==", encoding: "base64" }] },
					},
				}),
			}),
		);
		const msg = (await res.json()) as { result: { content: { text: string }[]; isError?: boolean } };
		expect(msg.result.isError).toBeFalsy();
		const art = JSON.parse(msg.result.content[0].text);
		expect(art.delete_on_expiry).toBe(true);
		expect(art.visibility).toBe("link");
	});
});
