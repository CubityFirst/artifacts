import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { getOwnedArtifact, serializeArtifact } from "../src/server/artifacts.ts";
import { randomId } from "../src/server/crypto.ts";
import { ensureSchema } from "../src/server/db.ts";
import worker from "../src/server/index.ts";
import { createToken } from "../src/server/tokens.ts";

let userId: string;
let token: string;

beforeAll(async () => {
	await ensureSchema(env.DB);
	userId = randomId(12);
	await env.DB.prepare(`INSERT INTO users (id, sub, created_at, last_login_at) VALUES (?, ?, 1, 1)`).bind(userId, `sub-${userId}`).run();
	({ token } = await createToken(env, userId, "test", null));
});

async function call(name: string, args: unknown) {
	const ctx = createExecutionContext();
	const request = new Request(`${env.APP_ORIGIN}/mcp`, {
		method: "POST",
		headers: {
			accept: "application/json, text/event-stream",
			"content-type": "application/json",
			"mcp-protocol-version": "2025-11-25",
			authorization: `Bearer ${token}`,
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
	});
	const res = await worker.fetch(request as Parameters<typeof worker.fetch>[0], env, ctx);
	await waitOnExecutionContext(ctx);
	const { result } = (await res.json()) as { result: { isError?: boolean; content: { type: string; text: string }[] } };
	return result;
}

/** The text of a successful result, after checking it carries no whitespace beyond the data's own. */
async function compact(name: string, args: unknown) {
	const result = await call(name, args);
	const text = result.content[0]!.text;
	expect(result.isError, text).toBeFalsy();
	expect(text, name).toBe(JSON.stringify(JSON.parse(text)));
	return text;
}

// Indentation, tabs, CRLF, blank lines, quotes, and JSON that is itself indented.
const HTML = '<ul>\n  <li>one</li>\n\n\t<li class="b">two \\n</li>\r\n</ul>\n';
const DATA = JSON.stringify({ a: [1, 2], b: { c: "  d  " } }, null, 2);

describe("MCP tool results", () => {
	it("every tool answers with compact JSON", async () => {
		const files = [{ path: "index.html", content: HTML }];
		const { id } = JSON.parse(await compact("publish_artifact", { title: "Two  spaces", files, tags: ["acme"] }));
		await compact("update_artifact", { id, description: "line one\n  line two" });
		await compact("edit_artifact_file", { id, path: "index.html", edits: [{ old_str: "one", new_str: "1" }] });
		await compact("get_artifact", { id, include_content: true });
		await compact("list_artifacts", {});
		await compact("set_artifact_sharing", { id, visibility: "link" });
		await compact("delete_artifact", { id });
		await compact("list_artifacts", { trash: true });
		await compact("restore_artifact", { id });
	});

	it("keeps the fields, their order and their values", async () => {
		const files = [{ path: "index.html", content: HTML }];
		const { id } = JSON.parse(await compact("publish_artifact", { title: "Order", files }));
		const text = await compact("update_artifact", { id, description: "line one\n  line two" });
		expect(text).toBe(JSON.stringify(serializeArtifact(env, await getOwnedArtifact(env, userId, id))));
	});

	it("returns files with their newlines and indentation unchanged", async () => {
		const files = [
			{ path: "data.json", content: DATA },
			{ path: "index.html", content: HTML },
		];
		const { id } = JSON.parse(await compact("publish_artifact", { title: "Whitespace", files }));
		const got = JSON.parse(await compact("get_artifact", { id, include_content: true })) as { files: { path: string; content: string }[] };
		expect(got.files.map(({ path, content }) => ({ path, content }))).toEqual(files);
	});

	it("still reports errors as plain text", async () => {
		expect(await call("get_artifact", { id: "missing" })).toEqual({
			isError: true,
			content: [{ type: "text", text: "Error: Artifact missing not found" }],
		});
	});
});
