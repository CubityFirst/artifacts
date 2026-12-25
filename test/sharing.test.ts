import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { type ArtifactRow, createArtifact, setSharing, type SharingInput, trashArtifact } from "../src/server/artifacts.ts";
import { sessionCookieName } from "../src/server/auth.ts";
import { randomId, sha256Hex, verifyPassword } from "../src/server/crypto.ts";
import { ensureSchema } from "../src/server/db.ts";
import worker from "../src/server/index.ts";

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
		// A password for a share that doesn't use one changes nothing.
		expect(await epochAfter({ password: PASSWORD })).toBe(4);
		expect((await row(art.id)).password_hash).toBeNull();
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

describe("PUT /artifacts/:id/sharing", () => {
	const cookie = randomId(32);
	beforeAll(async () => {
		await env.DB.prepare(`INSERT INTO sessions (id_hash, user_id, claims, created_at, expires_at) VALUES (?, ?, '{}', ?, ?)`)
			.bind(await sha256Hex(cookie), USER, Date.now(), Date.now() + HOUR)
			.run();
	});

	async function share(id: string, body: unknown) {
		const ctx = createExecutionContext();
		const request = new Request(`${env.APP_ORIGIN}/api/artifacts/${id}/sharing`, {
			method: "PUT",
			headers: { cookie: `${sessionCookieName(env)}=${cookie}`, origin: env.APP_ORIGIN, "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		const res = await worker.fetch(request as never, env, ctx);
		await waitOnExecutionContext(ctx);
		return res;
	}

	it("refuses a visibility that isn't one of the three, and changes nothing", async () => {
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

	it("keeps the visibility when none is given", async () => {
		const expires_at = Date.now() + HOUR;
		for (const visibility of [undefined, null]) {
			const art = await publish({ visibility: "private" });
			expect((await share(art.id, { visibility, expires_at })).status).toBe(200);
			expect(await row(art.id)).toMatchObject({ visibility: "private", expires_at, share_epoch: art.share_epoch });
		}
	});

	it("sets each of the three", async () => {
		const art = await publish({ visibility: "private" });
		for (const body of [{ visibility: "link" }, { visibility: "password", password: PASSWORD }, { visibility: "private" }]) {
			expect((await share(art.id, body)).status).toBe(200);
			expect((await row(art.id)).visibility).toBe(body.visibility);
		}
	});
});
