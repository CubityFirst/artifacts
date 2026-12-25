import { type Handler, Hono } from "hono";
import { api } from "./api.ts";
import { deleteUserData, purgeTrash, trashExpired } from "./artifacts.ts";
import { type AppEnv, authRoutes, sessionMiddleware } from "./auth.ts";
import { handleContent } from "./content.ts";
import { ensureSchema, getMeta, setMeta } from "./db.ts";
import { handleMcp } from "./mcp.ts";
import { prunePasswordAttempts } from "./throttle.ts";
import { backfillThumbnails } from "./thumbnails.ts";
import { upload } from "./upload.ts";

const app = new Hono<AppEnv>();
const serveAsset: Handler<AppEnv> = (c) => c.env.ASSETS.fetch(c.req.raw);

app.use("/api/*", sessionMiddleware);
app.use("/auth/*", sessionMiddleware);
app.route("/auth", authRoutes);
app.route("/api", api);
app.all("/mcp", (c) => handleMcp(c.req.raw, c.env, c.executionCtx as ExecutionContext));
app.route("/v1", upload);
app.get("/healthz", (c) => c.text("ok"));
// Everything else is the dashboard SPA (static assets, with index.html as the fallback).
app.all("*", serveAsset);

app.onError((err, c) => {
	console.error("Unhandled error:", err);
	return c.json({ error: "Something went wrong" }, 500);
});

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

/**
 * Whether only the static-files route handles this request, so nothing in it reads D1. Asks the router instead of
 * keeping a list of paths: any other route or middleware that matches, including one added later, makes it false.
 */
function isStaticRequest(request: Request, env: Env): boolean {
	// Hono answers HEAD with the GET routes.
	const method = request.method === "HEAD" ? "GET" : request.method;
	const [matched] = app.router.match(method, app.getPath(request, { env }));
	return matched.length === 1 && matched[0][0][0] === serveAsset;
}

export default {
	async fetch(request, env, ctx) {
		const host = new URL(request.url).host;
		if (host === new URL(env.CONTENT_ORIGIN).host && env.CONTENT_ORIGIN !== env.APP_ORIGIN) {
			await ensureSchema(env.DB);
			const res = await handleContent(request, env);
			return env.CONTENT_ORIGIN.startsWith("https://") ? withHeaders(res, HSTS) : res;
		}
		const schema = ensureSchema(env.DB);
		if (isStaticRequest(request, env)) {
			// Started early for the API calls that follow the page. If it fails, the next request tries again.
			ctx.waitUntil(schema.catch((err) => console.error("Schema check failed:", err)));
		} else {
			await schema;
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

interface IdentityService {
	listDeletedUsers(sinceMs: number): Promise<unknown>;
}

/** Removes local data for accounts deleted at the identity provider. */
async function syncDeletedUsers(env: Env) {
	const since = Number((await getMeta(env.DB, "identity_deleted_since")) ?? 0);
	// Next poll starts from when this one began; overlap is harmless because deletion is idempotent.
	const startedAt = Date.now();
	let deleted: unknown;
	try {
		deleted = await (env.IDENTITY as unknown as IdentityService).listDeletedUsers(since);
	} catch (err) {
		console.warn("IdentityService.listDeletedUsers unavailable:", err instanceof Error ? err.message : err);
		return;
	}
	const list = Array.isArray(deleted)
		? deleted
		: Array.isArray((deleted as { users?: unknown[] })?.users)
			? (deleted as { users: unknown[] }).users
			: [];
	for (const item of list) {
		const sub = typeof item === "string" ? item : ((item as { sub?: string }).sub ?? (item as { id?: string }).id);
		if (!sub) continue;
		const user = await env.DB.prepare(`SELECT id FROM users WHERE sub = ?`).bind(sub).first<{ id: string }>();
		if (user) {
			await deleteUserData(env, user.id);
			console.log(`Deleted local data for removed identity sub=${sub}`);
		}
	}
	await setMeta(env.DB, "identity_deleted_since", String(startedAt));
}
