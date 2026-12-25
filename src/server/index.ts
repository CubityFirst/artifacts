import { Hono } from "hono";
import { api } from "./api.ts";
import { deleteUserData, purgeTrash, trashExpired } from "./artifacts.ts";
import { type AppEnv, authRoutes, sessionMiddleware } from "./auth.ts";
import { handleContent } from "./content.ts";
import { ensureSchema, getMeta, setMeta } from "./db.ts";
import { prunePasswordAttempts } from "./throttle.ts";
import { backfillThumbnails } from "./thumbnails.ts";
import { upload } from "./upload.ts";

const app = new Hono<AppEnv>();

app.use("/api/*", sessionMiddleware);
app.use("/auth/*", sessionMiddleware);
app.route("/auth", authRoutes);
app.route("/api", api);
// Loaded on demand: the MCP library is most of the bundle, and only this route needs it.
app.all("/mcp", async (c) => (await import("./mcp.ts")).handleMcp(c.req.raw, c.env, c.executionCtx as ExecutionContext));
app.route("/v1", upload);
app.get("/healthz", (c) => c.text("ok"));
app.all("/assets/:file{.*}", async (c) => builtAsset(await c.env.ASSETS.fetch(c.req.raw)));
// Everything else is the dashboard SPA (static assets, with index.html as the fallback).
app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

app.onError((err, c) => {
	console.error("Unhandled error:", err);
	return c.json({ error: "Something went wrong" }, 500);
});

/**
 * The dashboard's own JS and CSS. Vite puts a content hash in every name under /assets/, so browsers may keep them.
 * A missing file comes back as index.html with a 200 (the SPA fallback); caching that would break the dashboard for a
 * year, so it becomes a 404. This is why the rule can't live in a `_headers` file, which matches by path alone.
 */
function builtAsset(res: Response): Response {
	const type = res.headers.get("content-type");
	if (res.status !== 200 || !type) return res;
	if (/^text\/html\b/i.test(type)) return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
	return withHeaders(res, { "cache-control": "public, max-age=31536000, immutable" });
}

const HSTS = { "strict-transport-security": "max-age=31536000" };

/**
 * Headers for every dashboard response. The dashboard must never be framed: a page on the content origin is
 * same-site with it, so a framed dashboard would load signed in and could be click-jacked.
 * The full policy is production-only because Vite's dev server needs inline scripts and a websocket.
 */
export function dashboardHeaders(env: Env): Record<string, string> {
	const headers: Record<string, string> = {
		"x-content-type-options": "nosniff",
		"x-frame-options": "DENY",
		"referrer-policy": "strict-origin-when-cross-origin",
		"content-security-policy": "frame-ancestors 'none'",
	};
	if (!env.APP_ORIGIN.startsWith("https://")) return headers;
	const content = new URL(env.CONTENT_ORIGIN).origin;
	headers["content-security-policy"] = [
		"default-src 'self'",
		"script-src 'self'",
		// React sets inline style attributes (thumbnail scaling, fades).
		"style-src 'self' 'unsafe-inline'",
		// Avatars come from the identity provider; thumbnails from the content origin.
		`img-src 'self' data: https: ${content}`,
		`media-src ${content}`,
		`frame-src ${content}`,
		"connect-src 'self'",
		"object-src 'none'",
		"base-uri 'none'",
		"form-action 'self'",
		"frame-ancestors 'none'",
	].join("; ");
	return { ...headers, ...HSTS };
}

function withHeaders(res: Response, extra: Record<string, string>): Response {
	if (res.status === 101) return res;
	const out = new Response(res.body, res);
	for (const [name, value] of Object.entries(extra)) out.headers.set(name, value);
	return out;
}

export default {
	async fetch(request, env, ctx) {
		await ensureSchema(env.DB);
		const host = new URL(request.url).host;
		if (host === new URL(env.CONTENT_ORIGIN).host && env.CONTENT_ORIGIN !== env.APP_ORIGIN) {
			const res = await handleContent(request, env);
			return env.CONTENT_ORIGIN.startsWith("https://") ? withHeaders(res, HSTS) : res;
		}
		return withHeaders(await app.fetch(request, env, ctx), dashboardHeaders(env));
	},

	async scheduled(_controller, env, ctx) {
		await ensureSchema(env.DB);
		const now = Date.now();
		await env.DB.batch([
			env.DB.prepare(`DELETE FROM sessions WHERE expires_at < ?`).bind(now),
			env.DB.prepare(`DELETE FROM auth_flows WHERE created_at < ?`).bind(now - 60 * 60 * 1000),
			...prunePasswordAttempts(env.DB, now),
		]);
		ctx.waitUntil(syncDeletedUsers(env));
		const trashed = await trashExpired(env, now);
		if (trashed) console.log(`Moved ${trashed} expired temporary artifact(s) to trash`);
		// Awaited, not waitUntil: a purge cut off between an artifact's D1 and R2 deletes would orphan its files.
		await purgeExpiredTrash(env);
		// Last, so a slow browser can't hold up the purge. Captures pictures that publishes missed and backfills old ones.
		const thumbs = await backfillThumbnails(env, { limit: 20 });
		if (thumbs.stored || thumbs.failed || thumbs.postponed) {
			console.log(`Thumbnails: ${thumbs.stored} captured, ${thumbs.failed} failed${thumbs.postponed ? ", rest postponed (Browser Rendering busy)" : ""}`);
		}
	},
} satisfies ExportedHandler<Env>;

/** Hard-deletes artifacts that have been in trash for 30 days, a bounded number per run. */
async function purgeExpiredTrash(env: Env) {
	const { deleted, remaining } = await purgeTrash(env, { limit: 100 });
	if (deleted || remaining) console.log(`Trash purge: deleted ${deleted}, ${remaining} left for the next run`);
}

/** The part of cubityfirst-auth's IdentityService used here (docs/CONNECTING.md in that repo). */
interface IdentityService {
	/** Accounts deleted after `sinceMs` (exclusive), oldest first. `userId` is the OIDC `sub`. */
	listDeletedUsers(sinceMs: number, limit: number): Promise<Array<{ userId: string; deletedAt: number }>>;
}

const DELETED_USERS_PAGE = 100;

/** Removes local data for accounts deleted at the identity provider. */
async function syncDeletedUsers(env: Env) {
	const identity = env.IDENTITY as unknown as IdentityService;
	// The time of the last deletion handled. Not the older "identity_deleted_since", which moved on past deletions
	// that were never applied, so this starts from the beginning once.
	let cursor = Number((await getMeta(env.DB, "identity_deleted_cursor")) ?? 0);
	for (;;) {
		let deleted: Awaited<ReturnType<IdentityService["listDeletedUsers"]>>;
		try {
			// From 1 ms earlier: two accounts can be deleted in the same millisecond, and seeing one twice is harmless.
			deleted = await identity.listDeletedUsers(cursor - 1, DELETED_USERS_PAGE);
		} catch (err) {
			console.warn("IdentityService.listDeletedUsers unavailable:", err instanceof Error ? err.message : err);
			return;
		}
		for (const { userId: sub } of deleted) {
			const user = await env.DB.prepare(`SELECT id FROM users WHERE sub = ?`).bind(sub).first<{ id: string }>();
			if (user) {
				await deleteUserData(env, user.id);
				console.log(`Deleted local data for removed identity sub=${sub}`);
			}
		}
		// Only now, so a deletion that failed is tried again next hour.
		const last = deleted.at(-1)?.deletedAt ?? cursor;
		if (last === cursor) return;
		await setMeta(env.DB, "identity_deleted_cursor", String(last));
		if (deleted.length < DELETED_USERS_PAGE) return;
		cursor = last;
	}
}
