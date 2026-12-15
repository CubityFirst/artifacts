import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
	createArtifact,
	deleteFromTrash,
	deleteUserData,
	getOwnedArtifact,
	listArtifacts,
	restoreFromTrash,
	serializeArtifact,
	trashArtifact,
	updateArtifact,
} from "../src/server/artifacts.ts";
import { sessionCookieName } from "../src/server/auth.ts";
import { randomId, sha256Hex } from "../src/server/crypto.ts";
import { ensureSchema } from "../src/server/db.ts";
import worker from "../src/server/index.ts";
import { listTags, renameTag, TAG_LIMITS, tagStatements } from "../src/server/tags.ts";
import { createToken } from "../src/server/tokens.ts";

const DAY = 24 * 60 * 60 * 1000;

beforeAll(() => ensureSchema(env.DB));

async function newUser() {
	const id = randomId(12);
	const now = Date.now();
	await env.DB.prepare(`INSERT INTO users (id, sub, email, name, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?)`)
		.bind(id, `sub-${id}`, `${id}@example.test`, `User ${id}`, now, now)
		.run();
	const cookie = randomId(32);
	await env.DB.prepare(`INSERT INTO sessions (id_hash, user_id, claims, created_at, expires_at) VALUES (?, ?, '{}', ?, ?)`)
		.bind(await sha256Hex(cookie), id, now, now + DAY)
		.run();
	const { token } = await createToken(env, id, "test", null);
	return { id, cookie, token };
}

function publish(userId: string, tags?: string[], title = "Report") {
	return createArtifact(env, userId, {
		title,
		files: [{ path: "index.html", content: `<h1>${title}</h1>` }],
		tags,
	});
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

async function mcp(token: string, name: string, args: Record<string, unknown>) {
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
				params: { name, arguments: args },
			}),
		}),
	);
	const msg = (await res.json()) as { result: { content: { text: string }[]; isError?: boolean } };
	const text = msg.result.content[0].text;
	return { isError: !!msg.result.isError, text, json: () => JSON.parse(text) };
}

async function tagsOf(userId: string, id: string) {
	return serializeArtifact(env, await getOwnedArtifact(env, userId, id)).tags;
}

async function tagNames(userId: string) {
	return (await listTags(env, userId)).map((t) => `${t.name}:${t.count}`);
}

async function tagRowCount(userId: string) {
	return (await env.DB.prepare(`SELECT COUNT(*) AS n FROM tags WHERE user_id = ?`).bind(userId).first<{ n: number }>())!.n;
}

describe("tags over MCP", () => {
	it("publish sets tags, reusing existing ones whatever their case, and list_artifacts filters by them", async () => {
		const user = await newUser();
		const first = await mcp(user.token, "publish_artifact", {
			title: "Landing page",
			files: [{ path: "index.html", content: "<p>hi</p>" }],
			tags: ["Acme Site", "drafts"],
		});
		expect(first.isError).toBe(false);
		expect(first.json().tags).toEqual(["Acme Site", "drafts"]);

		const second = await mcp(user.token, "publish_artifact", {
			title: "Pricing",
			files: [{ path: "index.html", content: "<p>$</p>" }],
			tags: ["  acme   site ", "ACME SITE"],
		});
		// One tag, spelled the way it was first created.
		expect(second.json().tags).toEqual(["Acme Site"]);
		expect(await tagNames(user.id)).toEqual(["Acme Site:2", "drafts:1"]);

		const listed = await mcp(user.token, "list_artifacts", { tag: "acme site" });
		expect(listed.json().total).toBe(2);
		expect(listed.json().items[0].tags).toEqual(["Acme Site"]);
		expect(
			(await mcp(user.token, "list_artifacts", { tag: "drafts" })).json().items.map((a: { title: string }) => a.title),
		).toEqual(["Landing page"]);
		expect((await mcp(user.token, "list_artifacts", { tag: "nope" })).json().total).toBe(0);
		// The trash listing has no tag filter; asking for one is an error, not a silently unfiltered list.
		const trashTag = await mcp(user.token, "list_artifacts", { trash: true, tag: "drafts" });
		expect(trashTag.isError).toBe(true);
		expect(trashTag.text).toContain("can't be combined with trash");

		const got = await mcp(user.token, "get_artifact", { id: first.json().id });
		expect(got.json().tags).toEqual(["Acme Site", "drafts"]);
	});

	it("update_artifact replaces tags without a new version, and [] clears them and drops unused tags", async () => {
		const user = await newUser();
		const art = await publish(user.id, ["one", "two"]);
		const res = await mcp(user.token, "update_artifact", { id: art.id, tags: ["two", "three"] });
		expect(res.json().tags).toEqual(["three", "two"]);
		expect(res.json().version).toBe(1);
		// Filing isn't editing: "Recently updated" order stays put.
		expect(res.json().updated_at).toBe(art.updated_at);
		expect(await tagNames(user.id)).toEqual(["three:1", "two:1"]);

		const withFiles = await mcp(user.token, "update_artifact", {
			id: art.id,
			files: [{ path: "b.txt", content: "b" }],
			tags: ["four"],
		});
		expect(withFiles.json().version).toBe(2);
		expect(withFiles.json().tags).toEqual(["four"]);

		const cleared = await mcp(user.token, "update_artifact", { id: art.id, tags: [] });
		expect(cleared.json().tags).toEqual([]);
		expect(await tagRowCount(user.id)).toBe(0);

		// Leaving tags out leaves them alone.
		await updateArtifact(env, user.id, art.id, { tags: ["keep"] });
		await mcp(user.token, "update_artifact", { id: art.id, title: "Renamed" });
		expect(await tagsOf(user.id, art.id)).toEqual(["keep"]);
	});

	it("rejects bad tags before storing anything, and won't mix tags into a version restore", async () => {
		const user = await newUser();
		const tooLong = "x".repeat(TAG_LIMITS.maxLength + 1);
		for (const tags of [
			[tooLong],
			["a,b"],
			[""],
			["bell\u0007"],
			Array.from({ length: TAG_LIMITS.perArtifact + 1 }, (_, i) => `t${i}`),
		]) {
			const res = await mcp(user.token, "publish_artifact", {
				title: "x",
				files: [{ path: "a.txt", content: "a" }],
				tags,
			});
			expect(res.isError).toBe(true);
		}
		expect((await listArtifacts(env, user.id, {})).total).toBe(0);
		expect(await tagRowCount(user.id)).toBe(0);

		const art = await publish(user.id, ["kept"]);
		const res = await mcp(user.token, "update_artifact", {
			id: art.id,
			restore_version: 1,
			tags: ["x"],
		});
		expect(res.isError).toBe(true);
		expect(res.text).toContain("restore_version can only be combined");
		expect(await tagsOf(user.id, art.id)).toEqual(["kept"]);
	});
});

describe("tag limits", () => {
	it("refuses a new tag past the account limit and commits nothing of that publish", async () => {
		const user = await newUser();
		const holder = await publish(user.id, ["seed"]);
		const other = await publish(user.id, ["seed"], "Other");
		// Fill the account straight in SQL: every tag needs an artifact, or the next write prunes it.
		const statements = [];
		for (let i = 1; i < TAG_LIMITS.perAccount; i++) {
			const id = randomId(12);
			statements.push(
				env.DB.prepare(`INSERT INTO tags (id, user_id, name, created_at) VALUES (?, ?, ?, 0)`).bind(id, user.id, `fill-${i}`),
				env.DB.prepare(`INSERT INTO artifact_tags (artifact_id, tag_id) VALUES (?, ?)`).bind(holder.id, id),
			);
		}
		await env.DB.batch(statements);
		expect(await tagRowCount(user.id)).toBe(TAG_LIMITS.perAccount);

		await expect(publish(user.id, ["one too many"], "Over")).rejects.toThrow(/reached its 500 tags/);
		expect((await listArtifacts(env, user.id, { q: "Over" })).total).toBe(0);
		expect(await tagRowCount(user.id)).toBe(TAG_LIMITS.perAccount);
		expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM tag_guard`).first<{ n: number }>())!.n).toBe(0);

		// A file update that brings a new tag fails as a whole: no new version, no tag.
		await expect(
			updateArtifact(env, user.id, other.id, { files: [{ path: "b.txt", content: "b" }], tags: ["seed", "brand new"] }),
		).rejects.toThrow(/reached its 500 tags/);
		const after = await getOwnedArtifact(env, user.id, other.id);
		expect(after.current_version).toBe(1);
		expect(after.file_count).toBe(1);

		// Existing names still work.
		const ok = await publish(user.id, ["FILL-7"], "Reuse");
		expect(serializeArtifact(env, ok).tags).toEqual(["fill-7"]);
	});

	it("stops a bulk add that would push an artifact past its limit, and rolls back the whole change", async () => {
		const user = await newUser();
		const full = await publish(
			user.id,
			Array.from({ length: TAG_LIMITS.perArtifact - 1 }, (_, i) => `t${i}`),
			"Full",
		);
		const other = await publish(user.id, [], "Other");
		const res = await dashboard(user.cookie, "POST", "/artifacts/bulk-tags", {
			ids: [full.id, other.id],
			add: ["new-a", "new-b"],
		});
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: string }).error).toContain(`at most ${TAG_LIMITS.perArtifact} tags`);
		expect(await tagsOf(user.id, other.id)).toEqual([]);
		expect((await tagsOf(user.id, full.id)).length).toBe(TAG_LIMITS.perArtifact - 1);
		expect(await tagRowCount(user.id)).toBe(TAG_LIMITS.perArtifact - 1);

		const one = await dashboard(user.cookie, "POST", "/artifacts/bulk-tags", {
			ids: [full.id, other.id],
			add: ["new-a"],
		});
		expect(one.status).toBe(200);
		expect((await tagsOf(user.id, full.id)).length).toBe(TAG_LIMITS.perArtifact);
	});
});

describe("tags on the dashboard", () => {
	it("filters the gallery, edits tags on one artifact and bulk-adds and removes them on a selection", async () => {
		const user = await newUser();
		const a = await publish(user.id, ["alpha"], "A");
		const b = await publish(user.id, [], "B");
		const c = await publish(user.id, ["alpha", "beta"], "C");

		const filtered = (await (await dashboard(user.cookie, "GET", "/artifacts?tag=ALPHA")).json()) as {
			total: number;
			items: { id: string; tags: string[] }[];
		};
		expect(filtered.total).toBe(2);
		expect(filtered.items.map((i) => i.id).sort()).toEqual([a.id, c.id].sort());

		const patched = await dashboard(user.cookie, "PATCH", `/artifacts/${b.id}`, {
			tags: ["gamma"],
		});
		expect(((await patched.json()) as { tags: string[] }).tags).toEqual(["gamma"]);
		expect((await dashboard(user.cookie, "PATCH", `/artifacts/${b.id}`, { tags: "gamma" })).status).toBe(400);

		const bulk = await dashboard(user.cookie, "POST", "/artifacts/bulk-tags", {
			ids: [a.id, b.id, c.id, "missing"],
			add: ["delta"],
			remove: ["alpha"],
		});
		expect(await bulk.json()).toEqual({ updated: 3 });
		expect(await tagsOf(user.id, a.id)).toEqual(["delta"]);
		expect(await tagsOf(user.id, b.id)).toEqual(["delta", "gamma"]);
		expect(await tagsOf(user.id, c.id)).toEqual(["beta", "delta"]);
		// alpha is on nothing now, so it's gone.
		const listed = (await (await dashboard(user.cookie, "GET", "/tags")).json()) as {
			items: { name: string; count: number }[];
		};
		expect(listed.items.map((t) => `${t.name}:${t.count}`)).toEqual(["beta:1", "delta:3", "gamma:1"]);
	});

	it("renames a tag, merges it into one that already has the new name, and deletes one without touching its artifacts", async () => {
		const user = await newUser();
		const a = await publish(user.id, ["proj-a"], "A");
		const b = await publish(user.id, ["Project A", "proj-a"], "B");
		const c = await publish(user.id, ["old"], "C");
		const ids = Object.fromEntries((await listTags(env, user.id)).map((t) => [t.name, t.id]));

		const renamed = await dashboard(user.cookie, "PATCH", `/tags/${ids.old}`, {
			name: "  New  name ",
		});
		expect(await renamed.json()).toMatchObject({
			tag: { id: ids.old, name: "New name", count: 1 },
			merged: false,
		});
		expect(await tagsOf(user.id, c.id)).toEqual(["New name"]);

		// Only the case changes: same tag, new spelling.
		const recased = await dashboard(user.cookie, "PATCH", `/tags/${ids.old}`, { name: "new NAME" });
		expect(await recased.json()).toMatchObject({
			tag: { id: ids.old, name: "new NAME" },
			merged: false,
		});

		const merged = await dashboard(user.cookie, "PATCH", `/tags/${ids["proj-a"]}`, {
			name: "project a",
		});
		expect(await merged.json()).toMatchObject({
			tag: { id: ids["Project A"], name: "Project A", count: 2 },
			merged: true,
		});
		expect(await tagsOf(user.id, a.id)).toEqual(["Project A"]);
		expect(await tagsOf(user.id, b.id)).toEqual(["Project A"]);

		expect((await dashboard(user.cookie, "PATCH", `/tags/${ids["Project A"]}`, { name: "a,b" })).status).toBe(400);

		expect((await dashboard(user.cookie, "DELETE", `/tags/${ids["Project A"]}`)).status).toBe(200);
		expect(await tagsOf(user.id, a.id)).toEqual([]);
		expect((await getOwnedArtifact(env, user.id, b.id)).id).toBe(b.id);
		expect((await dashboard(user.cookie, "DELETE", `/tags/${ids["Project A"]}`)).status).toBe(404);
	});

	it("keeps one user's tags and artifacts out of another's reach", async () => {
		const owner = await newUser();
		const other = await newUser();
		const art = await publish(owner.id, ["secret-project"]);
		const [tag] = await listTags(env, owner.id);

		expect((await dashboard(other.cookie, "GET", "/tags")).status).toBe(200);
		expect(((await (await dashboard(other.cookie, "GET", "/tags")).json()) as { items: unknown[] }).items).toEqual([]);
		expect((await dashboard(other.cookie, "PATCH", `/tags/${tag.id}`, { name: "mine" })).status).toBe(404);
		expect((await dashboard(other.cookie, "DELETE", `/tags/${tag.id}`)).status).toBe(404);
		const bulk = await dashboard(other.cookie, "POST", "/artifacts/bulk-tags", {
			ids: [art.id],
			add: ["x"],
			remove: ["secret-project"],
		});
		expect(await bulk.json()).toEqual({ updated: 0 });
		expect((await dashboard(other.cookie, "PATCH", `/artifacts/${art.id}`, { tags: [] })).status).toBe(404);
		const filtered = (await (await dashboard(other.cookie, "GET", "/artifacts?tag=secret-project")).json()) as { total: number };
		expect(filtered.total).toBe(0);

		expect(await tagsOf(owner.id, art.id)).toEqual(["secret-project"]);
		expect(await tagNames(owner.id)).toEqual(["secret-project:1"]);
		expect(await tagRowCount(other.id)).toBe(0);
	});
});

describe("tag edge cases", () => {
	it("bulk-removes more tags than one artifact may carry", async () => {
		const user = await newUser();
		const a = await publish(
			user.id,
			Array.from({ length: 10 }, (_, i) => `a${i}`),
			"A",
		);
		const b = await publish(
			user.id,
			Array.from({ length: 11 }, (_, i) => `b${i}`),
			"B",
		);
		const remove = [...(await tagsOf(user.id, a.id)), ...(await tagsOf(user.id, b.id))];
		expect(remove.length).toBe(21);
		const res = await dashboard(user.cookie, "POST", "/artifacts/bulk-tags", { ids: [a.id, b.id], remove });
		expect(await res.json()).toEqual({ updated: 2 });
		expect(await tagsOf(user.id, a.id)).toEqual([]);
		expect(await tagRowCount(user.id)).toBe(0);
	});

	it("won't merge into a tag that was renamed after the merge looked it up", async () => {
		const user = await newUser();
		const a = await publish(user.id, ["Alpha"], "A");
		const b = await publish(user.id, ["Beta"], "B");
		const ids = Object.fromEntries((await listTags(env, user.id)).map((t) => [t.name, t.id]));
		// Rename Beta to Gamma right after renameTag finds it as the merge target.
		const racing = {
			...env,
			DB: new Proxy(env.DB, {
				get(db, key) {
					if (key !== "prepare") {
						const value = Reflect.get(db, key);
						return typeof value === "function" ? value.bind(db) : value;
					}
					return (sql: string) => {
						const stmt = db.prepare(sql);
						if (!sql.includes("AND id != ?")) return stmt;
						return {
							bind: (...args: unknown[]) => ({
								first: async () => {
									const found = await stmt.bind(...args).first();
									await db.prepare(`UPDATE tags SET name = 'Gamma' WHERE id = ?`).bind(ids.Beta).run();
									return found;
								},
							}),
						};
					};
				},
			}),
		} as Env;
		await expect(renameTag(racing, user.id, ids.Alpha, "beta")).rejects.toMatchObject({ status: 409 });
		expect(await tagsOf(user.id, a.id)).toEqual(["Alpha"]);
		expect(await tagsOf(user.id, b.id)).toEqual(["Gamma"]);
	});

	it("tag writes for a create or update reach a trashed artifact, and bulk writes don't", async () => {
		const user = await newUser();
		const art = await publish(user.id, ["before"]);
		await trashArtifact(env, user.id, art.id);
		await env.DB.batch(tagStatements(env.DB, user.id, [art.id], { add: ["bulk"] }));
		await env.DB.batch(tagStatements(env.DB, user.id, [art.id], { set: ["after"] }, { includeTrash: true }));
		const trashed = await env.DB.prepare(
			`SELECT t.name FROM artifact_tags x JOIN tags t ON t.id = x.tag_id WHERE x.artifact_id = ?`,
		)
			.bind(art.id)
			.all<{ name: string }>();
		expect(trashed.results.map((r) => r.name)).toEqual(["after"]);
	});
});

describe("tags and trash", () => {
	it("trashed artifacts keep their tags but don't count; restoring brings them back; deleting forever drops unused tags", async () => {
		const user = await newUser();
		const live = await publish(user.id, ["shared"], "Live");
		const trashed = await publish(user.id, ["shared", "only-trashed"], "Trashed");
		await trashArtifact(env, user.id, trashed.id);

		expect(await tagNames(user.id)).toEqual(["only-trashed:0", "shared:1"]);
		expect((await listArtifacts(env, user.id, { tag: "shared" })).items.map((a) => a.id)).toEqual([live.id]);
		const trash = (await (await dashboard(user.cookie, "GET", "/trash")).json()) as {
			items: { id: string; tags: string[] }[];
		};
		expect(trash.items.find((i) => i.id === trashed.id)?.tags).toEqual(["only-trashed", "shared"]);

		// A bulk change can't reach into trash.
		await dashboard(user.cookie, "POST", "/artifacts/bulk-tags", {
			ids: [trashed.id],
			remove: ["shared"],
		});

		const restored = await restoreFromTrash(env, user.id, trashed.id);
		expect(serializeArtifact(env, restored).tags).toEqual(["only-trashed", "shared"]);
		expect(await tagNames(user.id)).toEqual(["only-trashed:1", "shared:2"]);

		await trashArtifact(env, user.id, trashed.id);
		await deleteFromTrash(env, user.id, trashed.id);
		expect(await tagNames(user.id)).toEqual(["shared:1"]);
		expect(
			(await env.DB.prepare(`SELECT COUNT(*) AS n FROM artifact_tags WHERE artifact_id = ?`)
				.bind(trashed.id)
				.first<{ n: number }>())!.n,
		).toBe(0);
	});

	it("deleting a user deletes their tags and links", async () => {
		const user = await newUser();
		const art = await publish(user.id, ["gone"]);
		await deleteUserData(env, user.id);
		expect(await tagRowCount(user.id)).toBe(0);
		expect(
			(await env.DB.prepare(`SELECT COUNT(*) AS n FROM artifact_tags WHERE artifact_id = ?`).bind(art.id).first<{ n: number }>())!
				.n,
		).toBe(0);
	});
});

describe("tags over the upload API", () => {
	async function upload(token: string, path: string, fields: [string, string][]) {
		const form = new FormData();
		form.append("file", new Blob(["<p>x</p>"], { type: "text/html" }), "index.html");
		for (const [k, v] of fields) form.append(k, v);
		const res = await call(
			new Request(`${env.APP_ORIGIN}${path}`, {
				method: "POST",
				headers: { authorization: `Bearer ${token}` },
				body: form,
			}),
		);
		return {
			status: res.status,
			body: (await res.json()) as { id: string; tags: string[]; error?: string },
		};
	}

	it("takes repeated or comma-separated tag fields; on an update they replace the tags, and an empty one clears them", async () => {
		const user = await newUser();
		const created = await upload(user.token, "/v1/artifacts", [
			["tag", "site, docs"],
			["tag", "Docs"],
		]);
		expect(created.status).toBe(201);
		expect(created.body.tags).toEqual(["docs", "site"]);

		const untouched = await upload(user.token, `/v1/artifacts/${created.body.id}`, []);
		expect(untouched.body.tags).toEqual(["docs", "site"]);
		const replaced = await upload(user.token, `/v1/artifacts/${created.body.id}`, [["tag", "release"]]);
		expect(replaced.body.tags).toEqual(["release"]);
		const cleared = await upload(user.token, `/v1/artifacts/${created.body.id}`, [["tag", ""]]);
		expect(cleared.body.tags).toEqual([]);

		const bad = await upload(user.token, "/v1/artifacts", [["tag", "x".repeat(TAG_LIMITS.maxLength + 1)]]);
		expect(bad.status).toBe(400);
	});
});
