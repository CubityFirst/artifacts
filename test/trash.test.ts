import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
	type ArtifactRow,
	createArtifact,
	deleteArtifact,
	editArtifactFile,
	getOwnedArtifact,
	listArtifacts,
	previewUrl,
	purgeTrash,
	restoreFromTrash,
	restoreVersion,
	setSharing,
	TRASH_TTL_MS,
	trashArtifact,
	trashExpired,
	updateArtifact,
} from "../src/server/artifacts.ts";
import { sessionCookieName } from "../src/server/auth.ts";
import { randomId, sha256Hex } from "../src/server/crypto.ts";
import { ensureSchema } from "../src/server/db.ts";
import worker from "../src/server/index.ts";
import { createToken } from "../src/server/tokens.ts";

const DAY = 24 * 60 * 60 * 1000;

beforeAll(() => ensureSchema(env.DB));

async function newUser(roles: string[] = []) {
	const id = randomId(12);
	const now = Date.now();
	await env.DB.prepare(
		`INSERT INTO users (id, sub, email, name, roles, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
	)
		.bind(id, `sub-${id}`, `${id}@example.test`, `User ${id}`, JSON.stringify(roles), now, now)
		.run();
	const cookie = randomId(32);
	await env.DB.prepare(
		`INSERT INTO sessions (id_hash, user_id, claims, created_at, expires_at) VALUES (?, ?, '{}', ?, ?)`,
	)
		.bind(await sha256Hex(cookie), id, now, now + DAY)
		.run();
	return { id, cookie };
}

function publish(userId: string, extra: Partial<Parameters<typeof createArtifact>[2]> = {}) {
	return createArtifact(env, userId, {
		title: "Report",
		files: [{ path: "index.html", content: "<h1>hello</h1>" }],
		visibility: "link",
		...extra,
	});
}

async function call(request: Request, bindings: Env = env) {
	const ctx = createExecutionContext();
	const res = await worker.fetch(request as Parameters<typeof worker.fetch>[0], bindings, ctx);
	await waitOnExecutionContext(ctx);
	return res;
}

/** Dashboard API call with a session cookie. */
function dashboard(cookie: string, method: string, path: string, body?: unknown, bindings?: Env) {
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
		bindings,
	);
}

function content(path: string, init?: RequestInit) {
	return call(new Request(`${env.CONTENT_ORIGIN}${path}`, init));
}

async function mcp(token: string, name: string, args: Record<string, unknown>) {
	const res = await call(
		new Request(`${env.APP_ORIGIN}/mcp`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
		}),
	);
	const msg = (await res.json()) as { result: { content: { text: string }[]; isError?: boolean } };
	return { isError: !!msg.result.isError, text: msg.result.content[0].text };
}

async function row(id: string) {
	return env.DB.prepare(`SELECT * FROM artifacts WHERE id = ?`).bind(id).first<ArtifactRow>();
}

async function blobCount(id: string) {
	return (await env.FILES.list({ prefix: `a/${id}/` })).objects.length;
}

async function backdate(id: string, deletedAt: number) {
	await env.DB.prepare(`UPDATE artifacts SET deleted_at = ? WHERE id = ?`).bind(deletedAt, id).run();
}

describe("soft delete visibility", () => {
	it("hides a trashed artifact from lists, counts, search and every edit path", async () => {
		const user = await newUser();
		const keep = await publish(user.id, { title: "Keep me" });
		const art = await publish(user.id, { title: "Trash me" });
		await trashArtifact(env, user.id, art.id);

		const list = await listArtifacts(env, user.id, {});
		expect(list.items.map((a) => a.id)).toEqual([keep.id]);
		expect(list.total).toBe(1);
		expect((await listArtifacts(env, user.id, { q: "Trash me" })).total).toBe(0);

		const res = await dashboard(user.cookie, "GET", "/artifacts");
		const body = (await res.json()) as { total: number; stats: { n: number }[] };
		expect(body.total).toBe(1);
		expect(body.stats.reduce((n, s) => n + s.n, 0)).toBe(1);
		expect((await dashboard(user.cookie, "GET", `/artifacts/${art.id}`)).status).toBe(404);

		const refused = [
			getOwnedArtifact(env, user.id, art.id),
			updateArtifact(env, user.id, art.id, { title: "x" }),
			updateArtifact(env, user.id, art.id, { files: [{ path: "a.txt", content: "a" }] }),
			editArtifactFile(env, user.id, art.id, "index.html", [{ old_str: "hello", new_str: "bye" }], {}),
			setSharing(env, user.id, art.id, { visibility: "link" }),
			restoreVersion(env, user.id, art.id, 1),
			trashArtifact(env, user.id, art.id),
		];
		for (const p of refused) await expect(p).rejects.toMatchObject({ status: 404 });
		expect((await dashboard(user.cookie, "PUT", `/artifacts/${art.id}/sharing`, { visibility: "link" })).status).toBe(404);
		const bulkShare = await dashboard(user.cookie, "POST", "/artifacts/bulk-sharing", { ids: [art.id], visibility: "link" });
		expect(await bulkShare.json()).toEqual({ updated: 0 });

		const stored = (await row(art.id))!;
		expect(stored.visibility).toBe("private");
		expect(stored.current_version).toBe(1);
		expect(stored.title).toBe("Trash me");
	});

	it("doesn't stop bulk sharing from reaching the rest of the selection", async () => {
		const user = await newUser();
		const first = await publish(user.id);
		const trashed = await publish(user.id);
		const last = await publish(user.id);
		const foreign = await publish((await newUser()).id);
		await trashArtifact(env, user.id, trashed.id);

		const ids = [first.id, trashed.id, foreign.id, "nope", last.id];
		const res = await dashboard(user.cookie, "POST", "/artifacts/bulk-sharing", { ids, visibility: "private" });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ updated: 2 });
		expect((await content(`/${first.slug}/`)).status).toBe(404);
		expect((await content(`/${last.slug}/`)).status).toBe(404);
		// Someone else's artifact is skipped, not changed.
		expect((await content(`/${foreign.slug}/`)).status).toBe(200);
	});

	it("serves the not-found page for share links, password links and preview URLs", async () => {
		const user = await newUser();
		const link = await publish(user.id);
		const pw = await publish(user.id, { visibility: "password", password: "hunter22" });
		const preview = await previewUrl(env, link);
		const pwUnlock = await content(`/${pw.slug}/`, { method: "POST", body: new URLSearchParams({ password: "hunter22" }) });
		const unlocked = pwUnlock.headers.get("location")!;
		expect((await content(`/${link.slug}/`)).status).toBe(200);
		expect((await content(new URL(preview).pathname)).status).toBe(200);
		expect((await content(new URL(unlocked).pathname)).status).toBe(200);

		await trashArtifact(env, user.id, link.id);
		await trashArtifact(env, user.id, pw.id);

		for (const path of [`/${link.slug}/`, `/${link.slug}/index.html`, `/${pw.slug}/`, new URL(preview).pathname, new URL(unlocked).pathname]) {
			const res = await content(path);
			expect(res.status, path).toBe(404);
			expect(await res.text()).toContain("Nothing here");
		}
		const post = await content(`/${pw.slug}/`, { method: "POST", body: new URLSearchParams({ password: "hunter22" }) });
		expect(post.status).toBe(404);
	});

	it("keeps the slug reserved while in trash", async () => {
		const user = await newUser();
		const art = await publish(user.id);
		await trashArtifact(env, user.id, art.id);
		const clash = env.DB.prepare(
			`INSERT INTO artifacts (id, user_id, slug, title, kind, entry, current_version, created_at, updated_at)
			 VALUES (?, ?, ?, 't', 'html', 'index.html', 1, 0, 0)`,
		)
			.bind(randomId(12), user.id, art.slug)
			.run();
		await expect(clash).rejects.toThrow(/UNIQUE/);
	});

	it("restores everything as it was, but private and with old links revoked", async () => {
		const user = await newUser();
		const art = await updateArtifact(env, user.id, (await publish(user.id, { visibility: "password", password: "pw-123456" })).id, {
			files: [{ path: "extra.css", content: "a{}" }],
			message: "v2",
		});
		const preview = await previewUrl(env, art);
		await trashArtifact(env, user.id, art.id);
		const back = await restoreFromTrash(env, user.id, art.id);

		expect(back).toMatchObject({
			title: art.title,
			slug: art.slug,
			current_version: 2,
			created_at: art.created_at,
			updated_at: art.updated_at,
			visibility: "private",
			password_hash: null,
			deleted_at: null,
		});
		expect(back.share_epoch).toBe(art.share_epoch + 1);
		expect((await listArtifacts(env, user.id, {})).total).toBe(1);
		// Old capability links stay dead after the restore; the slug only works once it's shared again.
		expect((await content(new URL(preview).pathname)).status).toBe(410);
		expect((await content(`/${art.slug}/`)).status).toBe(404);
		await setSharing(env, user.id, art.id, { visibility: "link" });
		expect((await content(`/${art.slug}/extra.css`)).status).toBe(200);

		await expect(restoreFromTrash(env, user.id, art.id)).rejects.toMatchObject({ status: 404 });
	});

	it("only lets the owner see, restore or delete their trash", async () => {
		const owner = await newUser();
		const other = await newUser();
		const art = await publish(owner.id);
		await trashArtifact(env, owner.id, art.id);
		expect(((await (await dashboard(other.cookie, "GET", "/trash")).json()) as { total: number }).total).toBe(0);
		expect((await dashboard(other.cookie, "POST", `/trash/${art.id}/restore`)).status).toBe(404);
		expect((await dashboard(other.cookie, "DELETE", `/trash/${art.id}`)).status).toBe(404);
		await dashboard(other.cookie, "POST", "/trash/empty");
		expect(await row(art.id)).not.toBeNull();
	});
});

describe("dashboard and MCP deletes move to trash", () => {
	it("single and bulk delete keep the data and list it in trash", async () => {
		const user = await newUser();
		const a = await publish(user.id);
		const b = await publish(user.id);
		const c = await publish(user.id);
		expect((await dashboard(user.cookie, "DELETE", `/artifacts/${a.id}`)).status).toBe(200);
		const bulk = await dashboard(user.cookie, "POST", "/artifacts/bulk-delete", { ids: [b.id, c.id, a.id, "nope"] });
		expect(((await bulk.json()) as { deleted: string[] }).deleted.sort()).toEqual([b.id, c.id].sort());

		for (const id of [a.id, b.id, c.id]) {
			expect((await row(id))!.deleted_at).toBeTypeOf("number");
			expect(await blobCount(id)).toBeGreaterThan(0);
		}
		const trash = (await (await dashboard(user.cookie, "GET", "/trash")).json()) as {
			total: number;
			items: { id: string; deleted_at: number; purge_at: number; url: null; preview_url?: string }[];
		};
		expect(trash.total).toBe(3);
		for (const item of trash.items) {
			expect(item.purge_at - item.deleted_at).toBe(TRASH_TTL_MS);
			expect(item.url).toBeNull();
			expect(item.preview_url).toBeUndefined();
		}
		expect((await dashboard(user.cookie, "POST", `/trash/${a.id}/restore`)).status).toBe(200);
		expect((await row(a.id))!.deleted_at).toBeNull();
	});

	it("MCP delete_artifact trashes, then get/list/update treat it as gone", async () => {
		const user = await newUser();
		const { token } = await createToken(env, user.id, "test");
		const art = await publish(user.id);
		const del = await mcp(token, "delete_artifact", { id: art.id });
		expect(del.isError).toBe(false);
		expect(JSON.parse(del.text)).toMatchObject({ deleted: art.id, purge_at: expect.any(String) });
		expect((await row(art.id))!.deleted_at).toBeTypeOf("number");

		expect((await mcp(token, "get_artifact", { id: art.id })).isError).toBe(true);
		expect(JSON.parse((await mcp(token, "list_artifacts", {})).text).total).toBe(0);
		expect((await mcp(token, "update_artifact", { id: art.id, title: "x" })).isError).toBe(true);
		expect((await mcp(token, "set_artifact_sharing", { id: art.id, visibility: "link" })).isError).toBe(true);
		expect((await mcp(token, "delete_artifact", { id: art.id })).isError).toBe(true);
	});
});

describe("bulk delete", () => {
	const bulkDelete = (cookie: string, body: unknown, bindings?: Env) =>
		dashboard(cookie, "POST", "/artifacts/bulk-delete", body, bindings);

	it("changes each selected artifact exactly as a single delete does, and nothing else", async () => {
		const user = await newUser();
		const shared = { visibility: "password", password: "hunter22", tags: ["acme"] } satisfies Partial<Parameters<typeof createArtifact>[2]>;
		const single = await publish(user.id, shared);
		const bulk = await publish(user.id, shared);
		const unselected = await publish(user.id);
		const before = { single: (await row(single.id))!, bulk: (await row(bulk.id))!, unselected: await row(unselected.id) };
		await trashArtifact(env, user.id, single.id);
		expect((await bulkDelete(user.cookie, { ids: [bulk.id] })).status).toBe(200);

		const changed = (from: ArtifactRow, to: ArtifactRow) =>
			Object.fromEntries(Object.entries(to).filter(([k, v]) => v !== from[k as keyof ArtifactRow]));
		const expected = { deleted_at: expect.any(Number), visibility: "private", password_hash: null, share_epoch: 1 };
		expect(changed(before.single, (await row(single.id))!)).toEqual(expected);
		expect(changed(before.bulk, (await row(bulk.id))!)).toEqual(expected);
		expect(await row(unselected.id)).toEqual(before.unselected);

		expect(await blobCount(bulk.id)).toBe(1);
		expect(await restoreFromTrash(env, user.id, bulk.id)).toMatchObject({ visibility: "private", deleted_at: null });
		expect((await listArtifacts(env, user.id, { tag: "acme" })).items.map((a) => a.id)).toEqual([bulk.id]);
	});

	it("returns what it moved in the order sent, each once, and skips the rest", async () => {
		const user = await newUser();
		const other = await newUser();
		const theirs = await publish(other.id);
		const trashed = await publish(user.id);
		await trashArtifact(env, user.id, trashed.id);
		await backdate(trashed.id, 1000);
		const untouched = { theirs: await row(theirs.id), trashed: await row(trashed.id) };
		const mine: string[] = [];
		for (let i = 0; i < 4; i++) mine.push((await publish(user.id)).id);
		// Neither insertion order nor id order, so only the request's order can produce it.
		const sorted = mine.toSorted();
		const order = [sorted[2], sorted[0], sorted[3], sorted[1]];

		const ids = [order[0], theirs.id, order[1], "nope", order[0], trashed.id, order[2], `${mine[0]} `, order[3], order[1]];
		const res = await bulkDelete(user.cookie, { ids });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ deleted: order });
		expect(await row(theirs.id)).toEqual(untouched.theirs);
		// Not trashed again: that would restart its 30 days.
		expect(await row(trashed.id)).toEqual(untouched.trashed);
		expect(await (await bulkDelete(user.cookie, { ids })).json()).toEqual({ deleted: [] });
	});

	it("handles unusual ids and bodies", async () => {
		const user = await newUser();
		const art = await publish(user.id);
		for (const body of [{}, { ids: null }, { ids: art.id }, { ids: { length: 1 } }, { ids: Array(201).fill(art.id) }, [art.id]]) {
			const res = await bulkDelete(user.cookie, body);
			expect(res.status).toBe(400);
			expect(await res.json()).toEqual({ error: "Provide up to 200 ids" });
		}
		expect(await (await bulkDelete(user.cookie, { ids: [] })).json()).toEqual({ deleted: [] });
		const near = [`${art.id}\0`, `${art.id}\0x`, `"${art.id}"`, null, 5, {}, [art.id, art.id]];
		expect(await (await bulkDelete(user.cookie, { ids: near })).json()).toEqual({ deleted: [] });
		expect((await row(art.id))!.deleted_at).toBeNull();

		// Ids are read with String(), so a number and a one-item list both name an artifact.
		const numeric = await publish(user.id);
		await env.DB.batch([
			env.DB.prepare(`PRAGMA defer_foreign_keys = on`),
			env.DB.prepare(`UPDATE artifacts SET id = '123' WHERE id = ?`).bind(numeric.id),
			env.DB.prepare(`UPDATE artifact_versions SET artifact_id = '123' WHERE artifact_id = ?`).bind(numeric.id),
			env.DB.prepare(`UPDATE artifact_files SET artifact_id = '123' WHERE artifact_id = ?`).bind(numeric.id),
		]);
		const most = [123, ...Array(198).fill("nope"), [art.id]];
		expect(await (await bulkDelete(user.cookie, { ids: most })).json()).toEqual({ deleted: ["123", art.id] });
	});

	it("runs as many statements for a large selection as for one artifact", async () => {
		const user = await newUser();
		const ids: string[] = [];
		for (let i = 0; i < 6; i++) ids.push((await publish(user.id)).id);
		const statements = async (selection: string[]) => {
			let n = 0;
			const DB = new Proxy(env.DB, {
				get(target, prop) {
					if (prop === "prepare") n++;
					const value = Reflect.get(target, prop);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			const bindings = new Proxy(env, { get: (target, key) => (key === "DB" ? DB : Reflect.get(target, key)) });
			const res = await bulkDelete(user.cookie, { ids: selection }, bindings);
			expect(await res.json()).toEqual({ deleted: selection });
			return n;
		};
		expect(await statements(ids.slice(1))).toBe(await statements(ids.slice(0, 1)));
	});
});

describe("MCP trash: list_artifacts trash and restore_artifact", () => {
	async function mcpRequest(token: string, method: string, params: Record<string, unknown>) {
		const res = await call(
			new Request(`${env.APP_ORIGIN}/mcp`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${token}`,
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
			}),
		);
		return (await res.json()) as { result: Record<string, unknown> };
	}

	it("lists only this user's trash, newest first, with deleted and purge times", async () => {
		const user = await newUser();
		const other = await newUser();
		const { token } = await createToken(env, user.id, "test");
		const live = await publish(user.id, { title: "Live" });
		const older = await publish(user.id, { title: "Older" });
		const newer = await publish(user.id, { title: "Newer" });
		const theirs = await publish(other.id, { title: "Theirs" });
		for (const a of [older, newer]) await trashArtifact(env, user.id, a.id);
		await trashArtifact(env, other.id, theirs.id);
		const olderAt = Date.now() - 2 * DAY;
		await backdate(older.id, olderAt);

		const res = await mcp(token, "list_artifacts", { trash: true });
		expect(res.isError).toBe(false);
		const body = JSON.parse(res.text) as { total: number; offset: number; items: Record<string, unknown>[] };
		expect(body.total).toBe(2);
		expect(body.items.map((i) => i.id)).toEqual([newer.id, older.id]);
		expect(body.items[1]).toEqual({
			id: older.id,
			title: "Older",
			kind: "html",
			deleted_at: new Date(olderAt).toISOString(),
			purge_at: new Date(olderAt + TRASH_TTL_MS).toISOString(),
		});
		expect(body.items.some((i) => i.id === live.id || i.id === theirs.id)).toBe(false);

		const page = JSON.parse((await mcp(token, "list_artifacts", { trash: true, limit: 1, offset: 1 })).text);
		expect(page).toMatchObject({ total: 2, offset: 1, items: [{ id: older.id }] });
		// The normal listing is unchanged by the new flag.
		expect(JSON.parse((await mcp(token, "list_artifacts", { trash: false })).text).total).toBe(1);
	});

	it("refuses query or kind with trash rather than ignoring them", async () => {
		const user = await newUser();
		const { token } = await createToken(env, user.id, "test");
		for (const extra of [{ query: "x" }, { kind: "html" }]) {
			const res = await mcp(token, "list_artifacts", { trash: true, ...extra });
			expect(res.isError).toBe(true);
			expect(res.text).toMatch(/can't be combined with trash/);
		}
	});

	it("restores a deleted artifact as private, says so, and its old link stays dead", async () => {
		const user = await newUser();
		const { token } = await createToken(env, user.id, "test");
		const art = await publish(user.id);
		expect((await content(`/${art.slug}/`)).status).toBe(200);
		await mcp(token, "delete_artifact", { id: art.id });

		const res = await mcp(token, "restore_artifact", { id: art.id });
		expect(res.isError).toBe(false);
		const body = JSON.parse(res.text);
		expect(body).toMatchObject({ id: art.id, visibility: "private", url: null, version: 1 });
		expect(body.note).toMatch(/private/);
		expect(body.note).toMatch(/stopped working/);
		expect(body.note).not.toMatch(/temporary|expiry/);
		expect((await row(art.id))!.deleted_at).toBeNull();
		expect((await content(`/${art.slug}/`)).status).toBe(404);
		expect(JSON.parse((await mcp(token, "list_artifacts", { trash: true })).text).total).toBe(0);
		expect(JSON.parse((await mcp(token, "list_artifacts", {})).text).items[0].id).toBe(art.id);
		expect((await mcp(token, "get_artifact", { id: art.id })).isError).toBe(false);

		// Already restored: nothing to undo.
		const again = await mcp(token, "restore_artifact", { id: art.id });
		expect(again).toMatchObject({ isError: true, text: expect.stringMatching(/not in trash/) });
	});

	it("won't restore someone else's artifact or a live one", async () => {
		const owner = await newUser();
		const intruder = await newUser();
		const { token } = await createToken(env, intruder.id, "test");
		const trashed = await publish(owner.id);
		await trashArtifact(env, owner.id, trashed.id);
		const live = await publish(intruder.id);

		expect((await mcp(token, "restore_artifact", { id: trashed.id })).isError).toBe(true);
		expect((await row(trashed.id))!.deleted_at).toBeTypeOf("number");
		expect((await mcp(token, "restore_artifact", { id: live.id })).text).toMatch(/not in trash/);
		expect((await mcp(token, "restore_artifact", { id: "nope" })).isError).toBe(true);
	});

	it("warns when a restored artifact is still temporary, or its sharing has already expired", async () => {
		const user = await newUser();
		const { token } = await createToken(env, user.id, "test");
		const pending = await publish(user.id, { temporary: true });
		await trashArtifact(env, user.id, pending.id);
		const kept = JSON.parse((await mcp(token, "restore_artifact", { id: pending.id })).text);
		expect(kept.delete_on_expiry).toBe(true);
		expect(kept.note).toContain(`stops working at ${new Date(pending.expires_at!).toISOString()}`);
		expect(kept.note).toContain("next hourly sweep after that moves it back to trash");

		// An expiry past Date's range (the dashboard API accepts any finite future time) must not turn a
		// successful restore into an error.
		const far = await publish(user.id, { temporary: true });
		await env.DB.prepare(`UPDATE artifacts SET expires_at = ? WHERE id = ?`).bind(9e15, far.id).run();
		await trashArtifact(env, user.id, far.id);
		const farBack = await mcp(token, "restore_artifact", { id: far.id });
		expect(farBack.isError).toBe(false);
		expect(JSON.parse(farBack.text).note).toContain("stops working when it expires");

		// What the hourly sweep leaves behind: trashed at expiry, delete_on_expiry cleared, expiry in the past.
		const swept = await publish(user.id, { temporary: true });
		await env.DB.prepare(`UPDATE artifacts SET expires_at = ? WHERE id = ?`).bind(Date.now() - 1000, swept.id).run();
		await trashExpired(env);
		expect((await row(swept.id))!.deleted_at).toBeTypeOf("number");
		const back = JSON.parse((await mcp(token, "restore_artifact", { id: swept.id })).text);
		expect(back.delete_on_expiry).toBe(false);
		expect(back.note).toMatch(/expiry has passed/);
		expect(back.note).not.toMatch(/moves back to trash/);
	});

	it("advertises the restore path in the tool list", async () => {
		const user = await newUser();
		const { token } = await createToken(env, user.id, "test");
		const { result } = await mcpRequest(token, "tools/list", {});
		const tools = result.tools as { name: string; description: string; inputSchema: { properties: Record<string, unknown> } }[];
		const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
		expect(byName.restore_artifact.description).toMatch(/private/);
		expect(byName.delete_artifact.description).toMatch(/restore_artifact/);
		expect(byName.delete_artifact.description).not.toMatch(/dashboard/);
		expect(byName.list_artifacts.inputSchema.properties).toHaveProperty("trash");
	});
});

describe("purge", () => {
	it("hard-deletes only artifacts trashed more than 30 days ago, R2 included", async () => {
		const user = await newUser();
		const old = await publish(user.id);
		const recent = await publish(user.id);
		const live = await publish(user.id);
		const now = Date.now();
		await trashArtifact(env, user.id, old.id);
		await trashArtifact(env, user.id, recent.id);
		await backdate(old.id, now - TRASH_TTL_MS - 1000);
		await backdate(recent.id, now - TRASH_TTL_MS + DAY);

		const res = await purgeTrash(env, { now });
		expect(res.deleted).toBeGreaterThanOrEqual(1);
		expect(await row(old.id)).toBeNull();
		expect(await blobCount(old.id)).toBe(0);
		expect(await env.DB.prepare(`SELECT 1 FROM artifact_versions WHERE artifact_id = ?`).bind(old.id).first()).toBeNull();
		expect(await row(recent.id)).not.toBeNull();
		expect(await blobCount(recent.id)).toBeGreaterThan(0);
		expect(await row(live.id)).not.toBeNull();
	});

	it("works in bounded batches and reports what is left", async () => {
		const user = await newUser();
		const ids: string[] = [];
		for (let i = 0; i < 3; i++) {
			const a = await publish(user.id);
			await trashArtifact(env, user.id, a.id);
			ids.push(a.id);
		}
		const first = await purgeTrash(env, { userId: user.id, limit: 2 });
		expect(first).toEqual({ deleted: 2, remaining: 1 });
		const second = await purgeTrash(env, { userId: user.id, limit: 2 });
		expect(second).toEqual({ deleted: 1, remaining: 0 });
		for (const id of ids) expect(await row(id)).toBeNull();
	});

	it("does not delete an artifact restored after it was picked for purging", async () => {
		const user = await newUser();
		const art = await publish(user.id);
		await trashArtifact(env, user.id, art.id);
		await restoreFromTrash(env, user.id, art.id);
		expect(await deleteArtifact(env, art.id, Number.MAX_SAFE_INTEGER)).toBe(false);
		expect(await row(art.id)).not.toBeNull();
		expect(await blobCount(art.id)).toBeGreaterThan(0);
	});

	it("runs from the hourly cron", async () => {
		const user = await newUser();
		const art = await publish(user.id);
		await trashArtifact(env, user.id, art.id);
		await backdate(art.id, Date.now() - TRASH_TTL_MS - DAY);
		const ctx = createExecutionContext();
		await worker.scheduled({ cron: "17 * * * *", scheduledTime: Date.now(), noRetry() {} } as ScheduledController, env, ctx);
		await waitOnExecutionContext(ctx);
		expect(await row(art.id)).toBeNull();
		expect(await blobCount(art.id)).toBe(0);
	});

	it("Delete forever and Empty trash only touch trashed artifacts", async () => {
		const user = await newUser();
		const live = await publish(user.id);
		const a = await publish(user.id);
		const b = await publish(user.id);
		await trashArtifact(env, user.id, a.id);
		await trashArtifact(env, user.id, b.id);
		expect((await dashboard(user.cookie, "DELETE", `/trash/${live.id}`)).status).toBe(404);
		expect((await dashboard(user.cookie, "DELETE", `/trash/${a.id}`)).status).toBe(200);
		expect(await row(a.id)).toBeNull();
		expect(await blobCount(a.id)).toBe(0);
		const empty = (await (await dashboard(user.cookie, "POST", "/trash/empty")).json()) as { remaining: number };
		expect(empty.remaining).toBe(0);
		expect(await row(b.id)).toBeNull();
		expect(await row(live.id)).not.toBeNull();
	});
});

describe("admin", () => {
	it("reports trash separately and still hard-deletes it with the user", async () => {
		const admin = await newUser(["admin"]);
		const user = await newUser();
		await publish(user.id);
		const trashed = await publish(user.id);
		await trashArtifact(env, user.id, trashed.id);
		const users = (await (await dashboard(admin.cookie, "GET", "/admin/users")).json()) as {
			items: { id: string; artifact_count: number; bytes: number; trash_count: number; trash_bytes: number }[];
		};
		const u = users.items.find((x) => x.id === user.id)!;
		expect(u).toMatchObject({ artifact_count: 1, trash_count: 1, trash_bytes: trashed.size_bytes, bytes: trashed.size_bytes });

		expect((await dashboard(admin.cookie, "DELETE", `/admin/users/${user.id}`)).status).toBe(200);
		expect(await row(trashed.id)).toBeNull();
		expect(await blobCount(trashed.id)).toBe(0);
	});
});
