import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { blobKey, createArtifact, listFiles } from "../src/server/artifacts.ts";
import { randomId } from "../src/server/crypto.ts";
import { ensureSchema } from "../src/server/db.ts";
import worker from "../src/server/index.ts";
import { createToken } from "../src/server/tokens.ts";

const OVER_BUDGET = "over the 200 KB read budget; request this path on its own";
let userId: string;
let token: string;

beforeAll(async () => {
	await ensureSchema(env.DB);
	userId = randomId(12);
	await env.DB.prepare(`INSERT INTO users (id, sub, created_at, last_login_at) VALUES (?, ?, 1, 1)`).bind(userId, `sub-${userId}`).run();
	({ token } = await createToken(env, userId, "test", null));
});

const publish = (files: { path: string; content: string }[]) => createArtifact(env, userId, { title: "Files", files });
const text = (path: string, size: number) => ({ path, content: path[0].repeat(size) });

/** R2 with `before` run ahead of every read. */
function slowFiles(before: (key: string) => Promise<void>) {
	return new Proxy(env.FILES, {
		get(bucket, prop) {
			if (prop === "get") return async (key: string) => (await before(key), bucket.get(key));
			const value = Reflect.get(bucket, prop);
			return typeof value === "function" ? value.bind(bucket) : value;
		},
	});
}

async function read(id: string, include_content: true | string[], FILES: R2Bucket = env.FILES) {
	const ctx = createExecutionContext();
	const request = new Request(`${env.APP_ORIGIN}/mcp`, {
		method: "POST",
		headers: {
			accept: "application/json, text/event-stream",
			"content-type": "application/json",
			"mcp-protocol-version": "2025-11-25",
			authorization: `Bearer ${token}`,
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_artifact", arguments: { id, include_content } } }),
	});
	const testEnv = new Proxy(env, { get: (e, prop) => (prop === "FILES" ? FILES : Reflect.get(e, prop)) });
	const res = await worker.fetch(request as Parameters<typeof worker.fetch>[0], testEnv, ctx);
	await waitOnExecutionContext(ctx);
	const { result } = (await res.json()) as { result: { isError?: boolean; content: { text: string }[] } };
	return result;
}

type Entry = { path: string; content?: string; content_omitted?: string };
const filesOf = (result: { content: { text: string }[] }) => (JSON.parse(result.content[0].text) as { files: Entry[] }).files;

describe("get_artifact with include_content", () => {
	it("skips a file that doesn't fit what is left of the budget, and still reads a later small one", async () => {
		const art = await publish([text("a.txt", 150 * 1024), text("b.txt", 100 * 1024), text("c.txt", 50 * 1024), text("d.txt", 1)]);
		const files = filesOf(await read(art.id, true));
		expect(files.map((f) => f.content?.length ?? f.content_omitted)).toEqual([150 * 1024, OVER_BUDGET, 50 * 1024, OVER_BUDGET]);
	});

	it("reads files at the same time, and lists them by path whichever read ends first", async () => {
		const art = await publish(["a", "b", "c", "d"].map((name) => ({ path: `${name}.txt`, content: `text of ${name}` })));
		let started = 0;
		let reading = 0;
		let most = 0;
		const ended: number[] = [];
		const FILES = slowFiles(async () => {
			const nth = started++;
			most = Math.max(most, ++reading);
			await new Promise((resolve) => setTimeout(resolve, 200 - nth * 50));
			reading--;
			ended.push(nth);
		});
		const files = filesOf(await read(art.id, true, FILES));
		expect(most).toBe(4);
		expect(ended).toEqual([3, 2, 1, 0]);
		expect(files.map((f) => [f.path, f.content])).toEqual([
			["a.txt", "text of a"],
			["b.txt", "text of b"],
			["c.txt", "text of c"],
			["d.txt", "text of d"],
		]);
	});

	it("reads only the chosen paths, says a binary was left out, and gives an empty text for a missing blob", async () => {
		const art = await publish(["a.txt", "b.png", "c.txt", "d.txt"].map((path) => ({ path, content: `text of ${path}` })));
		const gone = (await listFiles(env, art.id, 1)).find((f) => f.path === "c.txt")!;
		await env.FILES.delete(blobKey(art.id, gone.sha256));
		const files = filesOf(await read(art.id, ["c.txt", "b.png", "a.txt"]));
		expect(files.map((f) => [f.path, f.content, f.content_omitted])).toEqual([
			["a.txt", "text of a.txt", undefined],
			["b.png", undefined, "binary file"],
			["c.txt", "", undefined],
			["d.txt", undefined, undefined],
		]);
	});

	it("answers with an error when one read fails", async () => {
		const art = await publish(["a", "b", "c"].map((name) => ({ path: `${name}.txt`, content: name })));
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		let started = 0;
		const FILES = slowFiles(async () => {
			if (started++ === 1) throw new Error("R2 is down");
		});
		const failed = await read(art.id, true, FILES);
		log.mockRestore();
		expect(failed).toEqual({ isError: true, content: [{ type: "text", text: "Error: Something went wrong on the server. Try again." }] });
	});
});
