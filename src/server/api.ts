import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import {
	ArtifactError,
	compareVersions,
	deleteFromTrash,
	deleteUserData,
	estimatePrune,
	getOwnedArtifact,
	listArtifacts,
	listFiles,
	listTrash,
	listVersions,
	previewUrl,
	type PruneTarget,
	pruneVersions,
	purgeTrash,
	readTextFile,
	restoreFromTrash,
	restoreVersion,
	serializeArtifact,
	setSharing,
	storageUsage,
	TRASH_TTL_MS,
	trashArtifact,
	updateArtifact,
	type Visibility,
} from "./artifacts.ts";
import { type AppEnv, isAdmin, sameOrigin, type User } from "./auth.ts";
import { bulkTag, deleteTag, listTags, renameTag } from "./tags.ts";
import { recentFailures } from "./throttle.ts";
import { scheduleMissing, scheduleThumbnail, shownThumbnail, thumbnailsEnabled, thumbnailUrl } from "./thumbnails.ts";
import { createToken, listTokens, revokeToken, tokenExpiry } from "./tokens.ts";

export const api = new Hono<AppEnv & { Variables: { user: User } }>();

api.use("*", sameOrigin);
api.use("*", async (c, next) => {
	const session = c.get("session");
	if (!session) return c.json({ error: "Not signed in" }, 401);
	c.set("user", session.user);
	await next();
});

api.onError((err, c) => {
	if (err instanceof ArtifactError) return c.json({ error: err.message }, err.status);
	console.error("API error:", err);
	return c.json({ error: "Something went wrong" }, 500);
});

api.get("/me", (c) => {
	const session = c.get("session")!;
	const u = session.user;
	return c.json({
		user: {
			id: u.id,
			sub: u.sub,
			email: u.email,
			email_verified: !!u.email_verified,
			name: u.name,
			picture: u.picture,
			roles: u.roles,
			is_admin: isAdmin(u),
			created_at: u.created_at,
		},
		session: {
			created_at: session.createdAt,
			expires_at: session.expiresAt,
			// Claims from the id_token verified at sign-in (signature via JWKS, iss, aud, exp, nonce).
			id_token_claims: session.claims,
		},
		config: { app_origin: c.env.APP_ORIGIN, content_origin: c.env.CONTENT_ORIGIN, mcp_url: `${c.env.APP_ORIGIN}/mcp` },
	});
});

// Its own endpoint rather than part of /me, so the dashboard can refresh it after uploads and deletes.
api.get("/storage", async (c) => c.json(await storageUsage(c.env, c.get("user").id)));

api.get("/artifacts", async (c) => {
	const q = c.req.query();
	const [res, stats] = await Promise.all([
		listArtifacts(c.env, c.get("user").id, {
			q: q.q,
			kind: q.kind || undefined,
			visibility: q.visibility || undefined,
			tag: q.tag || undefined,
			sort: (["updated", "created", "title", "size"] as const).find((s) => s === q.sort),
			limit: q.limit ? Number(q.limit) : undefined,
			offset: q.offset ? Number(q.offset) : undefined,
		}),
		// The whole library, whatever the filter, so it needn't wait for the list.
		c.env.DB.prepare(
			`SELECT kind, COUNT(*) AS n, SUM(size_bytes) AS bytes FROM artifacts WHERE user_id = ? AND deleted_at IS NULL GROUP BY kind`,
		)
			.bind(c.get("user").id)
			.all<{ kind: string; n: number; bytes: number }>(),
	]);
	const items = await Promise.all(
		res.items.map(async (a) => ({
			...serializeArtifact(c.env, a),
			preview_url: await previewUrl(c.env, a),
			thumbnail_url: thumbnailUrl(a),
		})),
	);
	// Lazy backfill: listed artifacts without a picture get one in the background, a few per request.
	scheduleMissing(c.env, c.executionCtx as ExecutionContext, res.items);
	// With thumbnails off (local dev), cards without a picture fall back to live previews, as before.
	return c.json({ ...res, items, stats: stats.results, thumbnails: thumbnailsEnabled(c.env) });
});

/**
 * An artifact's gallery picture. It lives on the dashboard origin behind the owner's session, not on the
 * content origin, so it is never public, even for a private artifact, and needs no signed URL.
 * Cached only with revalidation: a picture of a private page must not outlive sign-out in the browser's cache.
 * The ETag makes the revalidation a cheap 304.
 */
api.get("/artifacts/:id/thumbnail", async (c) => {
	const art = await getOwnedArtifact(c.env, c.get("user").id, c.req.param("id"));
	if (shownThumbnail(art) === null || !art.thumb_key) return c.json({ error: "No thumbnail" }, 404);
	const headers = {
		"content-type": "image/webp",
		"cache-control": "private, no-cache",
		etag: `"${art.thumb_key.split("/").pop()}"`,
		"x-content-type-options": "nosniff",
		// The content origin is same-site, so the session cookie rides along on an <img> there: keep artifacts'
		// pages from embedding (or probing for) the owner's pictures.
		"cross-origin-resource-policy": "same-origin",
	};
	if (c.req.header("if-none-match") === headers.etag) return new Response(null, { status: 304, headers });
	const obj = await c.env.FILES.get(art.thumb_key);
	if (!obj) return c.json({ error: "No thumbnail" }, 404);
	return new Response(obj.body, { headers: { ...headers, "content-length": String(obj.size) } });
});

api.get("/artifacts/:id", async (c) => {
	const art = await getOwnedArtifact(c.env, c.get("user").id, c.req.param("id"));
	const requested = Number(c.req.query("version") || 0);
	// Guess the version so its files load alongside the version list. Only numbers this artifact has already
	// reached: one published while we read could be in the list but missing from files read a moment earlier.
	const guess = Number.isInteger(requested) && requested > 0 && requested < art.current_version ? requested : art.current_version;
	const [versions, guessedFiles, failures] = await Promise.all([
		listVersions(c.env, art.id),
		listFiles(c.env, art.id, guess),
		art.visibility === "password" ? recentFailures(c.env, art.id) : 0,
	]);
	const version = versions.some((v) => v.version === requested) ? requested : art.current_version;
	const files = version === guess ? guessedFiles : await listFiles(c.env, art.id, version);
	const viewingVersion = versions.find((v) => v.version === version)!;
	return c.json({
		...serializeArtifact(c.env, art),
		viewing_version: version,
		viewing_entry: viewingVersion.entry,
		preview_url: await previewUrl(c.env, art, version === art.current_version ? 0 : version),
		// Pinned to the version on screen, even when it is the current one: publishing while the page is open
		// must not change what the Download button gives you.
		zip_url: `${await previewUrl(c.env, art, version)}?zip=1`,
		files: files.map((f) => ({ path: f.path, content_type: f.content_type, size: f.size })),
		versions,
		failed_password_attempts_24h: failures,
	});
});

// Compare view: which files differ between two versions, and a pinned preview of each.
api.get("/artifacts/:id/compare", async (c) => {
	const art = await getOwnedArtifact(c.env, c.get("user").id, c.req.param("id"));
	return c.json(await compareVersions(c.env, art, Number(c.req.query("from")), Number(c.req.query("to"))));
});

// One text file of one version, for the compare view's line diff. Same origin as the dashboard, unlike the
// content origin, so the dashboard's connect-src can stay 'self'.
api.get("/artifacts/:id/text", async (c) => {
	const art = await getOwnedArtifact(c.env, c.get("user").id, c.req.param("id"));
	const text = await readTextFile(c.env, art, Number(c.req.query("version")), c.req.query("path") ?? "");
	return c.json({ text });
});

api.patch("/artifacts/:id", async (c) => {
	const body = await c.req.json<{ title?: string; description?: string; tags?: string[] }>();
	const art = await updateArtifact(c.env, c.get("user").id, c.req.param("id"), {
		title: typeof body.title === "string" ? body.title : undefined,
		description: typeof body.description === "string" ? body.description : undefined,
		// Validated (and rejected if not a list) by updateArtifact.
		tags: body.tags,
	});
	return c.json(serializeArtifact(c.env, art));
});

api.put("/artifacts/:id/sharing", async (c) => {
	const body = await c.req.json<{
		visibility?: Visibility;
		password?: string;
		expires_at?: number | null;
		regenerate_link?: boolean;
		delete_on_expiry?: boolean;
	}>();
	if (body.visibility && !["private", "link", "password"].includes(body.visibility)) {
		throw new ArtifactError("Invalid visibility");
	}
	const art = await setSharing(c.env, c.get("user").id, c.req.param("id"), {
		visibility: body.visibility,
		password: body.password || undefined,
		expires_at: body.expires_at,
		regenerate_link: !!body.regenerate_link,
		delete_on_expiry: typeof body.delete_on_expiry === "boolean" ? body.delete_on_expiry : undefined,
	});
	return c.json(serializeArtifact(c.env, art));
});

api.post("/artifacts/:id/restore", async (c) => {
	const { version } = await c.req.json<{ version: number }>();
	const art = await restoreVersion(c.env, c.get("user").id, c.req.param("id"), Number(version));
	scheduleThumbnail(c.env, c.executionCtx as ExecutionContext, art);
	return c.json(serializeArtifact(c.env, art));
});

// Deleting old versions frees storage. Unlike artifacts, they don't go to trash: they're gone for good, so the
// dashboard asks first and shows the estimate.

/** A version number or count from a URL. Strict: `Number()` would turn "" and " " into 0. */
function wholeNumber(raw: string, name: string): number {
	if (!/^\d{1,9}$/.test(raw)) throw new ArtifactError(`${name} must be a whole number`);
	return Number(raw);
}

api.get("/artifacts/:id/versions/delete-estimate", async (c) => {
	const { version, keep } = c.req.query();
	let target: PruneTarget;
	if (version !== undefined) target = { version: wholeNumber(version, "version") };
	else if (keep !== undefined) target = { keep: wholeNumber(keep, "keep") };
	else throw new ArtifactError("Say which version to delete, or how many to keep");
	return c.json(await estimatePrune(c.env, c.get("user").id, c.req.param("id"), target));
});

api.delete("/artifacts/:id/versions/:version", async (c) => {
	const target = { version: wholeNumber(c.req.param("version"), "version") };
	return c.json(await pruneVersions(c.env, c.get("user").id, c.req.param("id"), target));
});

// `{ keep, expect }`: `expect` is the list from the estimate the user confirmed, so only those versions can go.
// Checked by type, not coerced: Number(true) is 1, which would delete every old version.
api.post("/artifacts/:id/versions/prune", async (c) => {
	const body = await c.req.json<unknown>().catch(() => null);
	const { keep, expect } = (body && typeof body === "object" ? body : {}) as { keep?: unknown; expect?: unknown };
	if (typeof keep !== "number") throw new ArtifactError("keep must be a whole number of at least 1");
	if (!(Array.isArray(expect) && expect.every((v) => Number.isInteger(v)))) {
		throw new ArtifactError("expect must be the list of version numbers being deleted, from the estimate");
	}
	const target = { keep, expect: expect as number[] };
	return c.json(await pruneVersions(c.env, c.get("user").id, c.req.param("id"), target));
});

// Deleting moves to trash; /trash restores or deletes for good.
api.delete("/artifacts/:id", async (c) => {
	const art = await trashArtifact(c.env, c.get("user").id, c.req.param("id"));
	return c.json({ deleted: art.id });
});

api.post("/artifacts/bulk-delete", async (c) => {
	const { ids } = await c.req.json<{ ids: string[] }>();
	if (!Array.isArray(ids) || ids.length > 200) throw new ArtifactError("Provide up to 200 ids");
	const deleted: string[] = [];
	for (const id of ids) {
		try {
			deleted.push((await trashArtifact(c.env, c.get("user").id, String(id))).id);
		} catch (err) {
			if (!(err instanceof ArtifactError && err.status === 404)) throw err;
		}
	}
	return c.json({ deleted });
});

/** Ids that are missing or in trash are skipped, so one stale card can't leave the rest of a selection shared. */
api.post("/artifacts/bulk-sharing", async (c) => {
	const { ids, visibility } = await c.req.json<{ ids: string[]; visibility: Visibility }>();
	if (!Array.isArray(ids) || ids.length > 200) throw new ArtifactError("Provide up to 200 ids");
	if (visibility !== "private" && visibility !== "link") throw new ArtifactError("Bulk sharing supports private or link");
	let updated = 0;
	for (const id of ids) {
		try {
			await setSharing(c.env, c.get("user").id, String(id), { visibility });
			updated++;
		} catch (err) {
			if (!(err instanceof ArtifactError && err.status === 404)) throw err;
		}
	}
	return c.json({ updated });
});

/** Adds and/or removes tags on a selection. Ids that are missing, someone else's or in trash are skipped. */
api.post("/artifacts/bulk-tags", async (c) => {
	const { ids, add, remove } = await c.req.json<{ ids: string[]; add?: string[]; remove?: string[] }>();
	if (!Array.isArray(ids) || ids.length > 200) throw new ArtifactError("Provide up to 200 ids");
	const updated = await bulkTag(c.env, c.get("user").id, ids.map(String), { add, remove });
	return c.json({ updated });
});

// Tags ----------------------------------------------------------------------------

api.get("/tags", async (c) => c.json({ items: await listTags(c.env, c.get("user").id) }));

/** Renaming to another tag's name merges them; `merged` says so. */
api.patch("/tags/:id", async (c) => {
	const { name } = await c.req.json<{ name?: string }>();
	return c.json(await renameTag(c.env, c.get("user").id, c.req.param("id"), name));
});

api.delete("/tags/:id", async (c) => {
	await deleteTag(c.env, c.get("user").id, c.req.param("id"));
	return c.json({ deleted: c.req.param("id") });
});

// Trash ---------------------------------------------------------------------------

api.get("/trash", async (c) => {
	const q = c.req.query();
	const res = await listTrash(c.env, c.get("user").id, {
		limit: q.limit ? Number(q.limit) : undefined,
		offset: q.offset ? Number(q.offset) : undefined,
	});
	// No preview_url: trashed artifacts can't be opened on the content origin.
	const items = res.items.map((a) => ({
		...serializeArtifact(c.env, a),
		url: null,
		deleted_at: a.deleted_at!,
		purge_at: a.deleted_at! + TRASH_TTL_MS,
	}));
	return c.json({ ...res, items });
});

api.post("/trash/:id/restore", async (c) => {
	const art = await restoreFromTrash(c.env, c.get("user").id, c.req.param("id"));
	return c.json(serializeArtifact(c.env, art));
});

api.delete("/trash/:id", async (c) => {
	await deleteFromTrash(c.env, c.get("user").id, c.req.param("id"));
	return c.json({ deleted: c.req.param("id") });
});

/** Empty trash, in bounded batches: the client repeats while `remaining` > 0. */
api.post("/trash/empty", async (c) => c.json(await purgeTrash(c.env, { userId: c.get("user").id, limit: 50 })));

// Access tokens for MCP clients ------------------------------------------------

api.get("/tokens", async (c) => c.json({ items: await listTokens(c.env, c.get("user").id) }));

api.post("/tokens", async (c) => {
	const { name, expires_in_days } = await c.req.json<{ name?: string; expires_in_days?: number | null }>();
	const { token, row } = await createToken(c.env, c.get("user").id, String(name ?? ""), tokenExpiry(expires_in_days));
	return c.json({ token, item: row }, 201);
});

api.delete("/tokens/:id", async (c) => {
	const ok = await revokeToken(c.env, c.get("user").id, c.req.param("id"));
	return ok ? c.json({ revoked: true }) : c.json({ error: "Token not found" }, 404);
});

// Admin (gated on the `roles` claim containing "admin") --------------------------

/**
 * Roles are copied from the identity provider at sign-in and not re-checked until the next one, so admin routes
 * also need a recent sign-in. That bounds how long a removed admin role keeps working here.
 */
export const ADMIN_SESSION_MAX_AGE_MS = 12 * 60 * 60 * 1000;

const requireAdmin: MiddlewareHandler<AppEnv & { Variables: { user: User } }> = async (c, next) => {
	if (!isAdmin(c.get("user"))) return c.json({ error: "Admins only" }, 403);
	if (Date.now() - c.get("session")!.createdAt > ADMIN_SESSION_MAX_AGE_MS) {
		return c.json({ error: "Sign in again to use admin tools", code: "stale_session" }, 403);
	}
	await next();
};

api.get("/admin/users", requireAdmin, async (c) => {
	const { results } = await c.env.DB.prepare(
		// artifact_count and bytes exclude trash; trash_count and trash_bytes are reported separately.
		`SELECT u.id, u.sub, u.email, u.name, u.picture, u.roles, u.created_at, u.last_login_at,
		   COUNT(a.id) - COUNT(a.deleted_at) AS artifact_count,
		   COALESCE(SUM(CASE WHEN a.deleted_at IS NULL THEN a.size_bytes END), 0) AS bytes,
		   COUNT(a.deleted_at) AS trash_count,
		   COALESCE(SUM(CASE WHEN a.deleted_at IS NOT NULL THEN a.size_bytes END), 0) AS trash_bytes
		 FROM users u LEFT JOIN artifacts a ON a.user_id = u.id
		 GROUP BY u.id ORDER BY u.last_login_at DESC`,
	).all<Record<string, unknown> & { roles: string }>();
	return c.json({ items: results.map((u) => ({ ...u, roles: JSON.parse(u.roles || "[]") })) });
});

api.delete("/admin/users/:id", requireAdmin, async (c) => {
	const id = c.req.param("id");
	if (id === c.get("user").id) throw new ArtifactError("You can't delete your own account here");
	const row = await c.env.DB.prepare(`SELECT id FROM users WHERE id = ?`).bind(id).first();
	if (!row) return c.json({ error: "User not found" }, 404);
	await deleteUserData(c.env, id);
	return c.json({ deleted: id });
});
