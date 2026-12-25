import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { randomId } from "../src/server/crypto.ts";
import { ensureSchema } from "../src/server/db.ts";
import worker from "../src/server/index.ts";
import { createToken } from "../src/server/tokens.ts";

const PROTOCOL = "2025-11-25";
let token: string;

beforeAll(async () => {
	await ensureSchema(env.DB);
	const id = randomId(12);
	await env.DB.prepare(`INSERT INTO users (id, sub, created_at, last_login_at) VALUES (?, ?, 1, 1)`).bind(id, `sub-${id}`).run();
	({ token } = await createToken(env, id, "test", null));
});

async function mcp(method: string, bearer: string | null, body?: unknown) {
	const ctx = createExecutionContext();
	const request = new Request(`${env.APP_ORIGIN}/mcp`, {
		method,
		headers: {
			accept: "application/json, text/event-stream",
			"content-type": "application/json",
			"mcp-protocol-version": PROTOCOL,
			...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
		},
		body: body ? JSON.stringify(body) : undefined,
	});
	const res = await worker.fetch(request as Parameters<typeof worker.fetch>[0], env, ctx);
	await waitOnExecutionContext(ctx);
	return res;
}

describe("GET /mcp", () => {
	it("is a finished 405 rather than an event stream that never carries anything", async () => {
		const res = await mcp("GET", token);
		// Checked before the body is read: reading an endless stream would only time out.
		expect(res.status).toBe(405);
		expect(res.headers.get("allow")).toBe("POST, OPTIONS");
		expect(res.headers.get("access-control-allow-origin")).toBe("*");
		expect(res.headers.get("access-control-expose-headers")).toContain("www-authenticate");
		expect(await res.json()).toMatchObject({ jsonrpc: "2.0", error: { code: -32000 }, id: null });
	});

	it("still answers 401 first when the token is missing or wrong", async () => {
		for (const bearer of [null, `art_${"x".repeat(40)}`]) {
			const res = await mcp("GET", bearer);
			expect(res.status).toBe(401);
			expect(res.headers.get("www-authenticate")).toBe(`Bearer realm="artifacts"`);
			expect(res.headers.get("allow")).toBeNull();
			expect(await res.json()).toMatchObject({ jsonrpc: "2.0", error: { code: -32001 }, id: null });
		}
	});
});

describe("other /mcp methods", () => {
	it("POST initialize and tools/list work", async () => {
		const init = await mcp("POST", token, {
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "test", version: "1" } },
		});
		expect(init.status).toBe(200);
		expect(await init.json()).toMatchObject({ id: 1, result: { protocolVersion: PROTOCOL, serverInfo: { name: "artifacts" } } });

		const list = await mcp("POST", token, { jsonrpc: "2.0", id: 2, method: "tools/list" });
		expect(list.status).toBe(200);
		const { result } = (await list.json()) as { result: { tools: { name: string }[] } };
		expect(result.tools.map((t) => t.name)).toContain("publish_artifact");
	});

	it("DELETE is still accepted, though there is no session to end", async () => {
		expect((await mcp("DELETE", token)).status).toBe(200);
	});
});
