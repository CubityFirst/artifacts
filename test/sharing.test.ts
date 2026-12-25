import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { type ArtifactRow, createArtifact, setSharing, type SharingInput, trashArtifact } from "../src/server/artifacts.ts";
import { sessionCookieName } from "../src/server/auth.ts";
import { randomId, sha256Hex, verifyPassword } from "../src/server/crypto.ts";
import { ensureSchema } from "../src/server/db.ts";
import worker from "../src/server/index.ts";
import { createToken } from "../src/server/tokens.ts";

const USER = "sharing-user";
const PASSWORD = "correct horse";
const HOUR = 60 * 60 * 1000;

beforeAll(async () => {
	await ensureSchema(env.DB);
	await env.DB.prepare(`INSERT INTO users (id, sub, created_at, last_login_at) VALUES (?, ?, 0, 0)`).bind(USER, USER).run();
});

const publish = (extra: Partial<Parameters<typeof createArtifact>[2]> = {}) =>
	createArtifact(env, USER, { files: [{ path: "a.txt", content: "a" }], visibility: "link", ...extra });
const row = async (id: string) => (await env.DB.prepare(`SELECT * FROM artifacts WHERE id = ?`).bind(id).first<ArtifactRow>())!;

/** Runs `second` in full after `first` has read the artifact and before it writes anything. */
async function overlap(id: string, first: SharingInput, second: () => Promise<unknown>) {
	let ran = false;
	const DB = new Proxy(env.DB, {
		get(db, key) {
			if (key === "batch") {
				return async (statements: D1PreparedStatement[]) => {
					if (!ran) {
						ran = true;
						await second();
					}
					return db.batch(statements);
				};
			}
			const value = Reflect.get(db, key);
			return typeof value === "function" ? value.bind(db) : value;
		},
	});
	const bindings = new Proxy(env, { get: (target, key) => (key === "DB" ? DB : Reflect.get(target, key)) });
	try {
		return await setSharing(bindings, USER, id, first);
	} finally {
		expect(ran).toBe(true);
	}
}

describe("sharing changes made at the same time", () => {
	it("keep a new link when the other change is only an expiry", async () => {
		const art = await publish();
		const expires_at = Date.now() + HOUR;
		let slug = "";
		const saved = await overlap(art.id, { expires_at }, async () => {
			slug = (await setSharing(env, USER, art.id, { regenerate_link: true })).slug;
		});
		expect(slug).not.toBe(art.slug);
		expect(saved).toMatchObject({ slug, expires_at, visibility: "link", share_epoch: art.share_epoch + 1 });
	});

	it("keep a new visibility when the other change is only an expiry or a new link", async () => {
		const art = await publish();
		const expires_at = Date.now() + HOUR;
		await overlap(art.id, { expires_at }, () => setSharing(env, USER, art.id, { visibility: "private" }));
		expect(await row(art.id)).toMatchObject({ visibility: "private", expires_at });

		const other = await publish({ visibility: "password", password: PASSWORD });
		await overlap(other.id, { regenerate_link: true }, () => setSharing(env, USER, other.id, { visibility: "private" }));
		const after = await row(other.id);
		expect(after).toMatchObject({ visibility: "private", password_hash: null, share_epoch: other.share_epoch + 2 });
		expect(after.slug).not.toBe(other.slug);
	});

	it("keep a new password, and a new expiry", async () => {
		const art = await publish({ visibility: "password", password: PASSWORD });
		await overlap(art.id, { regenerate_link: true }, () => setSharing(env, USER, art.id, { password: "another one" }));
		expect(await verifyPassword("another one", (await row(art.id)).password_hash!)).toBe(true);

		const expires_at = Date.now() + HOUR;
		await overlap(art.id, { visibility: "link" }, () => setSharing(env, USER, art.id, { expires_at, delete_on_expiry: true }));
		expect(await row(art.id)).toMatchObject({ visibility: "link", password_hash: null, expires_at, delete_on_expiry: 1 });
	});

	it("refuse a new password once the share stopped using one", async () => {
		for (const visibility of ["private", "link"] as const) {
			const art = await publish({ visibility: "password", password: PASSWORD });
			const change = overlap(art.id, { password: "another one" }, () => setSharing(env, USER, art.id, { visibility }));
			await expect(change).rejects.toMatchObject({ status: 409 });
			expect(await row(art.id)).toMatchObject({ visibility, password_hash: null, share_epoch: art.share_epoch + 1 });
		}
	});

	it("protect the share when a new password comes with its visibility", async () => {
		const art = await publish({ visibility: "password", password: PASSWORD });
		const input: SharingInput = { visibility: "password", password: "another one" };
		const saved = await overlap(art.id, input, () => setSharing(env, USER, art.id, { visibility: "link" }));
		expect(saved).toMatchObject({ visibility: "password", share_epoch: art.share_epoch + 2 });
		expect(await verifyPassword("another one", saved.password_hash!)).toBe(true);
	});

	it("are refused when the settings no longer fit together", async () => {
		const art = await publish({ visibility: "password", password: PASSWORD });
		const keepPassword = overlap(art.id, { visibility: "password" }, () => setSharing(env, USER, art.id, { visibility: "private" }));
		await expect(keepPassword).rejects.toMatchObject({ status: 409 });
		expect(await row(art.id)).toMatchObject({ visibility: "private", password_hash: null });

		const temp = await publish({ expires_in_days: 1 });
		const autoDelete = overlap(temp.id, { delete_on_expiry: true }, () => setSharing(env, USER, temp.id, { expires_at: null }));
		await expect(autoDelete).rejects.toMatchObject({ status: 409 });
		expect(await row(temp.id)).toMatchObject({ expires_at: null, delete_on_expiry: 0 });
	});

	it("leave an artifact alone once it is in trash", async () => {
		const art = await publish();
		const change = overlap(art.id, { visibility: "link", regenerate_link: true }, () => trashArtifact(env, USER, art.id));
		await expect(change).rejects.toMatchObject({ status: 404 });
		expect(await row(art.id)).toMatchObject({ visibility: "private", slug: art.slug });
	});
});

describe("a single sharing change", () => {
	it("ends unlocked links exactly when who can open it changes", async () => {
		const art = await publish();
		const epochAfter = async (input: SharingInput) => (await setSharing(env, USER, art.id, input)).share_epoch - art.share_epoch;
		expect(await epochAfter({})).toBe(0);
		expect(await epochAfter({ visibility: "link" })).toBe(0);
		expect(await epochAfter({ expires_at: Date.now() + HOUR })).toBe(0);
		expect(await epochAfter({ delete_on_expiry: true })).toBe(0);
		expect(await epochAfter({ regenerate_link: true })).toBe(1);
		expect(await epochAfter({ visibility: "password", password: PASSWORD })).toBe(2);
		expect(await epochAfter({ visibility: "password" })).toBe(2);
		expect(await epochAfter({ password: "another one" })).toBe(3);
		expect(await epochAfter({ visibility: "link" })).toBe(4);
	});

	it("needs a password for password visibility, and an expiry for auto-delete", async () => {
		const art = await publish();
		await expect(setSharing(env, USER, art.id, { visibility: "password" })).rejects.toMatchObject({ status: 400 });
		await expect(setSharing(env, USER, art.id, { delete_on_expiry: true })).rejects.toMatchObject({ status: 400 });
		await expect(setSharing(env, USER, art.id, { expires_at: Date.now() - 1 })).rejects.toMatchObject({ status: 400 });
		await expect(setSharing(env, USER, art.id, { expires_at: Number.NaN })).rejects.toMatchObject({ status: 400 });
		expect(await row(art.id)).toMatchObject({ visibility: "link", expires_at: null, share_epoch: art.share_epoch });
	});
});

describe("sharing requests", () => {
	const cookie = randomId(32);
	let authorization: string;
	beforeAll(async () => {
		authorization = `Bearer ${(await createToken(env, USER, "test", null)).token}`;
		await env.DB.prepare(`INSERT INTO sessions (id_hash, user_id, claims, created_at, expires_at) VALUES (?, ?, '{}', ?, ?)`)
			.bind(await sha256Hex(cookie), USER, Date.now(), Date.now() + HOUR)
			.run();
	});

	async function send(path: string, init: RequestInit) {
		const ctx = createExecutionContext();
		const res = await worker.fetch(new Request(env.APP_ORIGIN + path, init) as never, env, ctx);
		await waitOnExecutionContext(ctx);
		return res;
	}
	const share = (id: string, body: unknown) =>
		send(`/api/artifacts/${id}/sharing`, {
			method: "PUT",
			headers: { cookie: `${sessionCookieName(env)}=${cookie}`, origin: env.APP_ORIGIN, "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	/** Whether an MCP tool call succeeded. */
	async function tool(name: string, args: unknown) {
		const res = await send("/mcp", {
			method: "POST",
			headers: { authorization, accept: "application/json, text/event-stream", "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
		});
		return !((await res.json()) as { result: { isError?: boolean } }).result.isError;
	}
	function upload(fields: Record<string, string | File>) {
		const body = new FormData();
		body.append("file", new File(["a"], "a.txt"));
		for (const [name, value] of Object.entries(fields)) body.append(name, value);
		return send("/v1/artifacts", { method: "POST", headers: { authorization }, body });
	}
	const count = async () => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM artifacts`).first<{ n: number }>())!.n;

	it("refuse a password the share wouldn't use, and change nothing", async () => {
		for (const from of ["private", "link"] as const) {
			const art = await publish({ visibility: from });
			const before = await row(art.id);
			for (const visibility of [undefined, "private", "link"]) {
				expect((await share(art.id, { visibility, password: PASSWORD })).status).toBe(400);
				expect(await tool("set_artifact_sharing", { id: art.id, visibility, password: PASSWORD })).toBe(false);
			}
			expect(await row(art.id)).toEqual(before);
		}
	});

	it("keep a password share as it is when switched away with a password", async () => {
		const art = await publish({ visibility: "password", password: PASSWORD });
		for (const visibility of ["private", "link"]) {
			expect((await share(art.id, { visibility, password: "another one" })).status).toBe(400);
		}
		expect(await row(art.id)).toMatchObject({ visibility: "password", password_hash: art.password_hash, share_epoch: art.share_epoch });
	});

	it("take a password with its visibility, and a new one for a share that has one", async () => {
		const art = await publish();
		expect(await tool("set_artifact_sharing", { id: art.id, visibility: "password", password: PASSWORD })).toBe(true);
		expect(await verifyPassword(PASSWORD, (await row(art.id)).password_hash!)).toBe(true);
		expect(await tool("set_artifact_sharing", { id: art.id, password: "another one" })).toBe(true);
		expect(await verifyPassword("another one", (await row(art.id)).password_hash!)).toBe(true);
		expect((await share(art.id, { password: PASSWORD })).status).toBe(200);
		expect(await verifyPassword(PASSWORD, (await row(art.id)).password_hash!)).toBe(true);
	});

	it("publish nothing when the password wouldn't be used", async () => {
		const before = await count();
		const files = [{ path: "a.txt", content: "a" }];
		for (const extra of [{}, { temporary: true }, { visibility: "link" }]) {
			expect(await tool("publish_artifact", { title: "a", files, password: PASSWORD, ...extra })).toBe(false);
		}
		for (const extra of [{}, { temporary: "true" }, { visibility: "link" }] as Record<string, string>[]) {
			expect((await upload({ password: PASSWORD, ...extra })).status).toBe(400);
			expect((await upload({ password: "", ...extra })).status).toBe(400);
			expect((await upload({ password: new File([PASSWORD], "password.txt"), ...extra })).status).toBe(400);
		}
		expect(await count()).toBe(before);
		const res = await upload({ password: PASSWORD, visibility: "password", temporary: "true" });
		expect(await res.json()).toMatchObject({ visibility: "password", has_password: true });
	});

	it("refuse a visibility that isn't one of the three, and change nothing", async () => {
		for (const from of ["private", "link"] as const) {
			const art = await publish({ visibility: from });
			const before = await row(art.id);
			for (const visibility of ["", "public", "Private", " ", 0, false, [], ["link"], {}]) {
				const res = await share(art.id, { visibility, expires_at: null });
				expect([visibility, res.status]).toEqual([visibility, 400]);
			}
			expect(await row(art.id)).toEqual(before);
		}
	});

	it("keep the visibility when none is given", async () => {
		const expires_at = Date.now() + HOUR;
		for (const visibility of [undefined, null]) {
			const art = await publish({ visibility: "private" });
			expect((await share(art.id, { visibility, expires_at })).status).toBe(200);
			expect(await row(art.id)).toMatchObject({ visibility: "private", expires_at, share_epoch: art.share_epoch });
		}
	});

	it("set each of the three", async () => {
		const art = await publish({ visibility: "private" });
		for (const body of [{ visibility: "link" }, { visibility: "password", password: PASSWORD }, { visibility: "private" }]) {
			expect((await share(art.id, body)).status).toBe(200);
			expect((await row(art.id)).visibility).toBe(body.visibility);
		}
	});
});
