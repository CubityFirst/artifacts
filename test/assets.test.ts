import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker, { dashboardHeaders } from "../src/server/index.ts";

const REVALIDATE = "public, max-age=0, must-revalidate";
const IMMUTABLE = "public, max-age=31536000, immutable";
const INDEX = "<!doctype html><title>Artifacts</title>";

const FILES: Record<string, { type: string; body: string }> = {
	"/assets/index-DhTRYIns.js": { type: "text/javascript; charset=utf-8", body: "console.log(1)" },
	"/assets/index-BLFffeus.css": { type: "text/css; charset=utf-8", body: "body{}" },
	"/assets/font-Ab12Cd34.woff2": { type: "font/woff2", body: "font" },
	"/icon.svg": { type: "image/svg+xml", body: "<svg/>" },
};

/** Answers like Workers static assets in single-page-application mode: unknown paths get index.html with a 200. */
const ASSETS = {
	async fetch(request: Request) {
		const file = FILES[new URL(request.url).pathname] ?? { type: "text/html; charset=utf-8", body: INDEX };
		const etag = `"${file.body.length}-${file.type}"`;
		const headers = { "cache-control": REVALIDATE, etag };
		if (request.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
		return new Response(request.method === "HEAD" ? null : file.body, { headers: { ...headers, "content-type": file.type } });
	},
};

// The tests run without a client build, so the dashboard's files are stubbed.
const withAssets = (extra: Partial<Env> = {}): Env => Object.assign(Object.create(env), { ASSETS, ...extra }) as Env;

async function app(path: string, init?: RequestInit, bindings = withAssets()) {
	const ctx = createExecutionContext();
	const request = new Request(`${bindings.APP_ORIGIN}${path}`, init) as Parameters<typeof worker.fetch>[0];
	const res = await worker.fetch(request, bindings, ctx);
	await waitOnExecutionContext(ctx);
	return res;
}

function expectSecurityHeaders(res: Response) {
	for (const [name, value] of Object.entries(dashboardHeaders(env))) expect(res.headers.get(name), name).toBe(value);
}

describe("caching of the dashboard's own files", () => {
	it("lets browsers keep hashed build output", async () => {
		for (const path of Object.keys(FILES).filter((p) => p.startsWith("/assets/"))) {
			for (const method of ["GET", "HEAD"]) {
				const res = await app(path, { method });
				expect(res.status, path).toBe(200);
				expect(res.headers.get("cache-control"), path).toBe(IMMUTABLE);
				expect(res.headers.get("content-type"), path).toBe(FILES[path].type);
				expect(new TextDecoder().decode(await res.arrayBuffer()), path).toBe(method === "GET" ? FILES[path].body : "");
				expectSecurityHeaders(res);
			}
		}
	});

	it("answers a missing asset with an uncached 404, never index.html", async () => {
		for (const path of ["/assets/index-made0up1.js", "/assets/index-made0up1.css", "/assets/"]) {
			const res = await app(path);
			expect(res.status, path).toBe(404);
			expect(res.headers.get("cache-control"), path).toBe("no-store");
			expect(await res.text(), path).not.toContain("<!doctype html>");
			expectSecurityHeaders(res);
		}
	});

	it("leaves a 304 as it is", async () => {
		const path = "/assets/index-DhTRYIns.js";
		const etag = (await app(path)).headers.get("etag")!;
		const res = await app(path, { headers: { "if-none-match": etag } });
		expect(res.status).toBe(304);
		expect(res.headers.get("cache-control")).toBe(REVALIDATE);
		expectSecurityHeaders(res);
	});

	it("keeps revalidating index.html and files without a hash", async () => {
		for (const path of ["/", "/a/abc123", "/assets", "/icon.svg"]) {
			const res = await app(path);
			expect(res.status, path).toBe(200);
			expect(res.headers.get("cache-control"), path).toBe(REVALIDATE);
			expect(await res.text(), path).toBe(FILES[path]?.body ?? INDEX);
			expectSecurityHeaders(res);
		}
	});
});
