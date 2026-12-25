import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { randomId } from "../src/server/crypto.ts";
import { ensureSchema } from "../src/server/db.ts";
import worker from "../src/server/index.ts";
import { createToken } from "../src/server/tokens.ts";

const PROTOCOL = "2025-11-25";
const NEW_PROTOCOL = "2026-07-28";
type Params = Record<string, unknown>;
let token: string;

beforeAll(async () => {
	await ensureSchema(env.DB);
	const id = randomId(12);
	await env.DB.prepare(`INSERT INTO users (id, sub, created_at, last_login_at) VALUES (?, ?, 1, 1)`).bind(id, `sub-${id}`).run();
	({ token } = await createToken(env, id, "test", null));
});

async function mcp(method: string, bearer: string | null, body?: unknown, headers: Record<string, string> = {}) {
	const ctx = createExecutionContext();
	const request = new Request(`${env.APP_ORIGIN}/mcp`, {
		method,
		headers: {
			accept: "application/json, text/event-stream",
			"content-type": "application/json",
			"mcp-protocol-version": PROTOCOL,
			...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
			...headers,
		},
		body: body ? JSON.stringify(body) : undefined,
	});
	const res = await worker.fetch(request as Parameters<typeof worker.fetch>[0], env, ctx);
	await waitOnExecutionContext(ctx);
	return res;
}

/** Since 2026-07-28 there is no handshake: every request carries its version and client, partly repeated in headers. */
function newRpc(method: string, params: Params = {}) {
	const _meta = {
		"io.modelcontextprotocol/protocolVersion": NEW_PROTOCOL,
		"io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
		"io.modelcontextprotocol/clientCapabilities": {},
	};
	const headers = { "mcp-protocol-version": NEW_PROTOCOL, "mcp-method": method, ...(params.name ? { "mcp-name": String(params.name) } : {}) };
	return mcp("POST", token, { jsonrpc: "2.0", id: 1, method, params: { ...params, _meta } }, headers);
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

/** Both protocol generations, each with the requests a real client of its kind sends. */
const CLIENTS = [
	{ name: "older (2025-11-25)", protocol: PROTOCOL, rpc: (method: string, params?: Params) => mcp("POST", token, { jsonrpc: "2.0", id: 1, method, params }) },
	{ name: "newer (2026-07-28)", protocol: NEW_PROTOCOL, rpc: newRpc },
];

describe.each(CLIENTS)("an MCP client, $name", ({ protocol, rpc }) => {
	async function result(method: string, params?: Params) {
		const res = await rpc(method, params);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("application/json");
		expect(res.headers.get("access-control-allow-origin")).toBe("*");
		return ((await res.json()) as { result: any }).result;
	}

	it("connects, and is told the tools never change", async () => {
		const hello =
			protocol === PROTOCOL
				? await result("initialize", { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "test", version: "1" } })
				: await result("server/discover");
		expect(hello.protocolVersion ?? hello.supportedVersions).toEqual(protocol === PROTOCOL ? protocol : [protocol]);
		expect(hello.capabilities).toEqual({ tools: { listChanged: false } });
		expect(hello.instructions).toMatch(/^Hosts files and sites you publish/);
	});

	it("gets the slimmed tool list", async () => {
		const { tools } = await result("tools/list");
		expect(tools.map((t: { name: string }) => t.name)).toEqual([
			"publish_artifact",
			"update_artifact",
			"edit_artifact_file",
			"get_artifact",
			"list_artifacts",
			"set_artifact_sharing",
			"delete_artifact",
			"restore_artifact",
		]);
		expect(tools[6]).toEqual({
			name: "delete_artifact",
			title: "Delete artifact",
			description: "Moves to trash; links stop working. Undo within 30 days with restore_artifact (it comes back private).",
			inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
			annotations: { destructiveHint: true, idempotentHint: true },
		});
		// It goes into the context of every session, so growth should be a decision and not a side effect.
		expect(JSON.stringify(tools).length).toBeLessThan(7_800);
		expect(JSON.stringify(tools)).not.toMatch(/\$schema|"execution"|9007199254740991/);
	});

	it("calls a tool, and reads our own error when the call fails", async () => {
		const listed = await result("tools/call", { name: "list_artifacts", arguments: { query: "no such artifact" } });
		expect(listed.isError).toBeUndefined();
		expect(JSON.parse(listed.content[0].text)).toEqual({ total: 0, offset: 0, items: [] });

		const failed = await result("tools/call", { name: "get_artifact", arguments: { id: "nope" } });
		expect(failed).toMatchObject({ isError: true, content: [{ type: "text", text: "Error: Artifact nope not found" }] });
	});

	it("is told which argument is wrong, and that a tool doesn't exist", async () => {
		const bad = await result("tools/call", { name: "get_artifact", arguments: { id: 5 } });
		expect(bad.isError).toBe(true);
		expect(bad.content[0].text).toBe(
			"Input validation error: Invalid arguments for tool get_artifact: id: Invalid input: expected string, received number",
		);

		const unknown = await rpc("tools/call", { name: "nope", arguments: {} });
		expect(unknown.status).toBe(200);
		expect(await unknown.json()).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Tool nope not found" } });
	});

	it("gets 401 without a token, 405 for GET, an answer to DELETE and 202 for a notification", async () => {
		const version = { "mcp-protocol-version": protocol };
		for (const method of ["GET", "POST", "DELETE"]) expect((await mcp(method, null, undefined, version)).status).toBe(401);
		expect((await mcp("GET", token, undefined, version)).status).toBe(405);
		// DELETE ends a session, and the newer protocol has none.
		expect((await mcp("DELETE", token, undefined, version)).status).toBe(protocol === PROTOCOL ? 200 : 400);
		const note = await mcp("POST", token, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }, version);
		expect(note.status).toBe(202);
		expect(await note.text()).toBe("");
	});
});

describe("what only newer clients do", () => {
	it("a subscription ends at once instead of staying open", async () => {
		const res = await newRpc("subscriptions/listen", { notifications: { toolsListChanged: true } });
		// Reading to the end would time out if the stream were held open.
		expect(await res.text()).toContain('"notifications":{}');
	});

	it("a browser may send the headers the protocol requires", async () => {
		const res = await mcp("OPTIONS", null);
		expect(res.status).toBe(204);
		const allowed = res.headers.get("access-control-allow-headers")!.split(", ");
		expect(allowed).toEqual(expect.arrayContaining(["authorization", "content-type", "mcp-protocol-version", "mcp-method", "mcp-name"]));
	});
});
