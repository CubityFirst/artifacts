import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import * as client from "openid-client";
import { randomId, sha256Hex } from "./crypto.ts";
import { type IdentityClaims, callbackUrl, getOidcConfig, OIDC_SCOPES, postLogoutUrl } from "./oidc.ts";

export interface User {
	id: string;
	sub: string;
	email: string | null;
	email_verified: number;
	name: string | null;
	picture: string | null;
	roles: string[];
	created_at: number;
	last_login_at: number;
}

export interface Session {
	user: User;
	idHash: string;
	claims: Record<string, unknown>;
	createdAt: number;
	expiresAt: number;
}

export type AppEnv = { Bindings: Env; Variables: { session: Session | null } };

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const FLOW_TTL_MS = 10 * 60 * 1000;

const isSecure = (env: Env) => env.APP_ORIGIN.startsWith("https://");

/**
 * Cookie names carry the `__Host-` prefix over https. Browsers only accept such a cookie from this exact host
 * (Secure, Path=/, no Domain), so a page on a sibling subdomain, such as the content origin, cannot plant one
 * that this host would then read. Plain http (local dev) can't use the prefix.
 */
const LEGACY_SESSION_COOKIE = "art_session";
export const sessionCookieName = (env: Env) => (isSecure(env) ? "__Host-art_session" : LEGACY_SESSION_COOKIE);
const flowCookieName = (env: Env) => (isSecure(env) ? "__Host-art_auth_flow" : "art_auth_flow");

export const isAdmin = (user: User) => user.roles.includes("admin");

/** True for ASCII control characters and the backslash, none of which belong in a local path. */
const isUnsafePathChar = (ch: string) => {
	const code = ch.charCodeAt(0);
	return code < 0x20 || code === 0x7f || code === 0x5c;
};

/**
 * Where to send the browser after sign-in: a path on this origin, or "/". Browsers drop tabs and newlines from
 * URLs, so "/" + TAB + "/evil.example" would be read as "//evil.example", another site. Reject such characters,
 * then resolve the value the way a browser would and require this origin.
 */
export function safeReturnTo(env: Env, value: string | undefined | null): string {
	if (!value || !value.startsWith("/") || [...value].some(isUnsafePathChar)) return "/";
	try {
		const url = new URL(value, env.APP_ORIGIN);
		if (url.origin !== env.APP_ORIGIN) return "/";
		// Normalising can leave a path that itself starts with "//" (from "/.//host"); never hand that back.
		const path = url.pathname + url.search + url.hash;
		return path.startsWith("//") ? "/" : path;
	} catch {
		return "/";
	}
}

/** Cookie-authenticated requests that change something must come from the dashboard itself. */
export const sameOrigin: MiddlewareHandler<AppEnv> = async (c, next) => {
	if (c.req.method !== "GET" && c.req.method !== "HEAD") {
		const origin = c.req.header("origin");
		if (origin !== c.env.APP_ORIGIN) return c.json({ error: "Cross-origin request rejected" }, 403);
	}
	await next();
};

/** Loads the session (if any) for every dashboard request. */
export const sessionMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
	c.set("session", await loadSession(c));
	await next();
};

async function loadSession(c: Context<AppEnv>): Promise<Session | null> {
	const raw = getCookie(c, sessionCookieName(c.env));
	if (!raw) return null;
	const idHash = await sha256Hex(raw);
	const row = await c.env.DB.prepare(
		`SELECT s.id_hash, s.claims, s.created_at AS s_created, s.expires_at, u.*
		 FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id_hash = ?`,
	)
		.bind(idHash)
		.first<User & { id_hash: string; claims: string; s_created: number; expires_at: number; roles: string }>();
	if (!row || row.expires_at < Date.now()) return null;
	const { id_hash, claims, s_created, expires_at, ...user } = row;
	return {
		user: { ...user, roles: parseRoles(user.roles) },
		idHash: id_hash,
		claims: JSON.parse(claims),
		createdAt: s_created,
		expiresAt: expires_at,
	};
}

function parseRoles(value: unknown): string[] {
	try {
		const parsed = typeof value === "string" ? JSON.parse(value) : value;
		return Array.isArray(parsed) ? parsed.filter((r): r is string => typeof r === "string") : [];
	} catch {
		return [];
	}
}

export const authRoutes = new Hono<AppEnv>();

// Sign-out is a POST; without this a page on another origin of the same site could sign the visitor out.
authRoutes.use("*", sameOrigin);

/** Sign-in failures go back to the sign-in page as a short code, never as text taken from the request. */
const authError = (code: string) => `/?auth_error=${code}`;

authRoutes.get("/login", async (c) => {
	const config = await getOidcConfig(c.env);
	const flowId = randomId(32);
	const codeVerifier = client.randomPKCECodeVerifier();
	const state = client.randomState();
	const nonce = client.randomNonce();
	await c.env.DB.prepare(
		`INSERT INTO auth_flows (id, state, nonce, code_verifier, return_to, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
	)
		.bind(flowId, state, nonce, codeVerifier, safeReturnTo(c.env, c.req.query("return_to")), Date.now())
		.run();
	setCookie(c, flowCookieName(c.env), flowId, {
		httpOnly: true,
		secure: isSecure(c.env),
		sameSite: "Lax",
		path: "/",
		maxAge: FLOW_TTL_MS / 1000,
	});
	const url = client.buildAuthorizationUrl(config, {
		redirect_uri: callbackUrl(c.env),
		scope: OIDC_SCOPES,
		code_challenge: await client.calculatePKCECodeChallenge(codeVerifier),
		code_challenge_method: "S256",
		state,
		nonce,
	});
	return c.redirect(url.href);
});

authRoutes.get("/callback", async (c) => {
	const flowId = getCookie(c, flowCookieName(c.env));
	deleteCookie(c, flowCookieName(c.env), { path: "/", secure: isSecure(c.env) });
	const providerError = c.req.query("error");
	if (providerError) {
		// Only the provider's error code, and only if it looks like one; the sign-in page words the message.
		return c.redirect(authError(/^[a-z_]{1,40}$/.test(providerError) ? providerError : "failed"));
	}
	if (!flowId) return c.redirect(authError("flow_expired"));

	// Single use: fetch and delete the flow before doing anything with it.
	const flow = await c.env.DB.prepare(`DELETE FROM auth_flows WHERE id = ? RETURNING *`)
		.bind(flowId)
		.first<{ state: string; nonce: string; code_verifier: string; return_to: string; created_at: number }>();
	if (!flow || Date.now() - flow.created_at > FLOW_TTL_MS) {
		return c.redirect(authError("flow_expired"));
	}

	const config = await getOidcConfig(c.env);
	// Rebuild the URL on the registered origin so redirect_uri matches byte for byte.
	const currentUrl = new URL(`${callbackUrl(c.env)}${new URL(c.req.url).search}`);
	let tokens: Awaited<ReturnType<typeof client.authorizationCodeGrant>>;
	try {
		// Verifies state, iss (incl. the authorization response iss parameter), PKCE, and the
		// id_token's RS256 signature (JWKS), iss, aud == client_id, exp, iat and nonce.
		tokens = await client.authorizationCodeGrant(config, currentUrl, {
			pkceCodeVerifier: flow.code_verifier,
			expectedState: flow.state,
			expectedNonce: flow.nonce,
			idTokenExpected: true,
		});
	} catch (err) {
		console.error("OIDC callback failed:", err instanceof Error ? `${err.name}: ${err.message}` : String(err));
		return c.redirect(authError("not_verified"));
	}
	const claims = tokens.claims() as IdentityClaims | undefined;
	if (!claims?.sub) return c.redirect(authError("not_verified"));

	const user = await upsertUser(c.env, claims);
	const sessionToken = randomId(43);
	const now = Date.now();
	await c.env.DB.prepare(
		`INSERT INTO sessions (id_hash, user_id, id_token, claims, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)`,
	)
		.bind(await sha256Hex(sessionToken), user.id, tokens.id_token ?? null, JSON.stringify(claims), now, now + SESSION_TTL_MS)
		.run();
	console.log(`OIDC sign-in verified for sub=${claims.sub} (roles: ${(claims.roles ?? []).join(",") || "none"})`);
	setCookie(c, sessionCookieName(c.env), sessionToken, {
		httpOnly: true,
		secure: isSecure(c.env),
		sameSite: "Lax",
		path: "/",
		maxAge: SESSION_TTL_MS / 1000,
	});
	clearLegacySessionCookie(c);
	return c.redirect(safeReturnTo(c.env, flow.return_to));
});

/** Drops the pre-`__Host-` session cookie, which is no longer read, so it doesn't linger in the browser. */
function clearLegacySessionCookie(c: Context<AppEnv>) {
	if (sessionCookieName(c.env) !== LEGACY_SESSION_COOKIE) deleteCookie(c, LEGACY_SESSION_COOKIE, { path: "/", secure: true });
}

/** Users are keyed on the provider's stable `sub`, never on email. */
async function upsertUser(env: Env, claims: IdentityClaims): Promise<User> {
	const now = Date.now();
	const roles = JSON.stringify(Array.isArray(claims.roles) ? claims.roles.filter((r) => typeof r === "string") : []);
	const row = await env.DB.prepare(
		`INSERT INTO users (id, sub, email, email_verified, name, picture, roles, created_at, last_login_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(sub) DO UPDATE SET
		   email = excluded.email, email_verified = excluded.email_verified, name = excluded.name,
		   picture = excluded.picture, roles = excluded.roles, last_login_at = excluded.last_login_at
		 RETURNING *`,
	)
		.bind(
			randomId(16),
			claims.sub,
			claims.email ?? null,
			claims.email_verified ? 1 : 0,
			claims.name ?? null,
			typeof claims.picture === "string" && /^https:\/\//.test(claims.picture) ? claims.picture : null,
			roles,
			now,
			now,
		)
		.first<User & { roles: string }>();
	return { ...row!, roles: parseRoles(row!.roles) };
}

/**
 * Sign-out: delete our session, then send the browser to the provider's
 * end_session_endpoint (RP-initiated logout) with id_token_hint.
 */
authRoutes.post("/logout", async (c) => {
	const session = c.get("session");
	let redirect = "/";
	if (session) {
		const row = await c.env.DB.prepare(`DELETE FROM sessions WHERE id_hash = ? RETURNING id_token`)
			.bind(session.idHash)
			.first<{ id_token: string | null }>();
		if (row?.id_token) {
			const config = await getOidcConfig(c.env);
			redirect = client.buildEndSessionUrl(config, {
				id_token_hint: row.id_token,
				post_logout_redirect_uri: postLogoutUrl(c.env),
			}).href;
		}
	}
	deleteCookie(c, sessionCookieName(c.env), { path: "/", secure: isSecure(c.env) });
	clearLegacySessionCookie(c);
	return c.json({ redirect });
});
