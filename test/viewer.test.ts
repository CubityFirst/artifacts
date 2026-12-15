import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
	ArtifactError,
	type ArtifactRow,
	blobKey,
	createArtifact,
	editArtifactFile,
	LIMITS,
	listFiles,
	previewUrl,
} from "../src/server/artifacts.ts";
import { handleContent } from "../src/server/content.ts";
import { ensureSchema } from "../src/server/db.ts";
import { MAX_MARKDOWN_BYTES, MAX_PREVIEW_BYTES } from "../src/server/render.ts";

const USER = "u_viewer";

beforeAll(async () => {
	await ensureSchema(env.DB);
	await env.DB.prepare(`INSERT OR IGNORE INTO users (id, sub, created_at, last_login_at) VALUES (?, ?, 0, 0)`)
		.bind(USER, "sub-viewer")
		.run();
});

/** One-file artifact whose only file is `path`, `bytes` long. */
function oneFile(path: string, bytes: number) {
	return createArtifact(env, USER, { title: "Big", files: [{ path, content: "x".repeat(bytes) }], entry: path });
}

/** Deletes the file's bytes from storage, so any attempt to read them shows up as "contents are missing". */
async function dropBody(art: ArtifactRow) {
	const [file] = await listFiles(env, art.id, art.current_version);
	await env.FILES.delete(blobKey(art.id, file!.sha256));
}

function open(url: string, init: RequestInit = {}) {
	return handleContent(new Request(url, { ...init, headers: { "sec-fetch-dest": "document", ...init.headers } }), env);
}

describe("text viewers and big files", () => {
	it("render a file right at the limit as usual", async () => {
		const art = await oneFile("notes.txt", MAX_PREVIEW_BYTES);
		const res = await open(await previewUrl(env, art));
		expect(res.status).toBe(200);
		const html = await res.text();
		expect(html).toContain("<pre><code");
		expect(html).not.toContain("too large to preview");
	});

	it.each(["notes.md", "app.ts", "notes.txt", "rows.csv", "data.json"])(
		"show a too-large page for %s without reading the file",
		async (path) => {
			const art = await oneFile(path, MAX_PREVIEW_BYTES + 1);
			// With the body gone, a viewer that still fetched it would answer 404 "missing".
			await dropBody(art);
			const res = await open(await previewUrl(env, art));
			expect(res.status).toBe(200);
			expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
			const html = await res.text();
			expect(html).toContain("too large to preview");
			expect(html).toContain("2.0 MB");
			const raw = `${path}?raw=1`;
			expect(html).toContain(`href="${raw}"`);
			expect(html).toContain(`href="${raw}&amp;download=1"`);
			expect(html).not.toContain("<pre>");
		},
	);

	it("answers HEAD with no body", async () => {
		const art = await oneFile("notes.txt", MAX_PREVIEW_BYTES + 1);
		const res = await open(await previewUrl(env, art), { method: "HEAD" });
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("");
	});

	it("use the file's name, not a path, in the Raw link of a file in a folder", async () => {
		const art = await createArtifact(env, USER, {
			title: "Nested",
			files: [
				{ path: "index.html", content: "<p>hi</p>" },
				{ path: "logs/server.txt", content: "x".repeat(MAX_PREVIEW_BYTES + 1) },
			],
		});
		const html = await (await open(`${await previewUrl(env, art)}logs/server.txt`)).text();
		expect(html).toContain("too large to preview");
		expect(html).toContain(`href="server.txt?raw=1"`);
	});

	it("keep Raw and Download at the requested URL when a slash in it was encoded", async () => {
		const art = await createArtifact(env, USER, {
			title: "Encoded",
			files: [
				{ path: "index.html", content: "<p>hi</p>" },
				{ path: "logs/server.txt", content: "x".repeat(MAX_PREVIEW_BYTES + 1) },
			],
		});
		const base = await previewUrl(env, art);
		const html = await (await open(`${base}logs%2Fserver.txt`)).text();
		expect(html).toContain("too large to preview");
		// Relative to /…/logs%2Fserver.txt, "server.txt?raw=1" would point at a file that doesn't exist.
		expect(html).toContain(`href="logs%2Fserver.txt?raw=1"`);
		const raw = await open(`${base}logs%2Fserver.txt?raw=1`);
		expect(raw.status).toBe(200);
		expect(raw.headers.get("content-length")).toBe(String(MAX_PREVIEW_BYTES + 1));
		await raw.body?.cancel();
	});

	it("never turn a file name into a URL scheme in the Raw link", async () => {
		const art = await createArtifact(env, USER, {
			title: "Scheme",
			files: [
				{ path: "index.html", content: "<p>hi</p>" },
				{ path: "javascript:x.md", content: "# hi" },
			],
		});
		const html = await (await open(`${await previewUrl(env, art)}javascript:x.md`)).text();
		expect(html).toContain("<h1>hi</h1>");
		expect(html).toContain(`href="javascript%3Ax.md?raw=1"`);
	});

	it("still serve Raw and Download of any size", async () => {
		const size = MAX_PREVIEW_BYTES + 1;
		const art = await oneFile("notes.md", size);
		const base = `${await previewUrl(env, art)}notes.md`;

		const raw = await open(`${base}?raw=1`);
		expect(raw.status).toBe(200);
		expect(raw.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
		expect(raw.headers.get("content-length")).toBe(String(size));
		expect((await raw.arrayBuffer()).byteLength).toBe(size);

		const download = await open(`${base}?download=1`);
		expect(download.status).toBe(200);
		expect(download.headers.get("content-disposition")).toContain("attachment");
		expect((await download.arrayBuffer()).byteLength).toBe(size);

		const range = await open(`${base}?raw=1`, { headers: { range: "bytes=0-9" } });
		expect(range.status).toBe(206);
		expect(await range.text()).toBe("xxxxxxxxxx");
	});
});

describe("Markdown viewer and long files", () => {
	const doc = (bytes: number) => `# Title\n\n${"x".repeat(bytes - 9)}`;

	it("formats a file right at the Markdown limit", async () => {
		const art = await createArtifact(env, USER, { title: "Doc", files: [{ path: "doc.md", content: doc(MAX_MARKDOWN_BYTES) }] });
		const html = await (await open(await previewUrl(env, art))).text();
		expect(html).toContain("<h1>Title</h1>");
	});

	it("shows longer files as source in the code view, with Raw and Download", async () => {
		const art = await createArtifact(env, USER, { title: "Doc", files: [{ path: "doc.md", content: doc(MAX_MARKDOWN_BYTES + 1) }] });
		const res = await open(await previewUrl(env, art));
		expect(res.status).toBe(200);
		const html = await res.text();
		expect(html).not.toContain("<h1>Title</h1>");
		expect(html).not.toContain("too large to preview");
		expect(html).toContain(`<pre><code class="language-md"># Title`);
		expect(html).toContain(`href="doc.md?raw=1"`);
		expect(html).toContain(`href="doc.md?raw=1&amp;download=1"`);
	});

});

describe("editing big text files", () => {
	const edit = [{ old_str: "x", new_str: "y" }];

	it("refuses a file over the edit limit before reading it", async () => {
		const art = await oneFile("big.txt", LIMITS.maxEditBytes + 1);
		await dropBody(art);
		// Reading the body would fail with 404 "missing"; the size check must come first.
		const err = await editArtifactFile(env, USER, art.id, "big.txt", edit, {}).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(ArtifactError);
		expect((err as ArtifactError).status).toBe(413);
		expect((err as ArtifactError).message).toContain("update_artifact");
	});

	it("still edits a file at the limit", async () => {
		const art = await createArtifact(env, USER, {
			title: "Edit",
			files: [{ path: "big.txt", content: `${"x".repeat(LIMITS.maxEditBytes - 6)}needle` }],
		});
		const edited = await editArtifactFile(env, USER, art.id, "big.txt", [{ old_str: "needle", new_str: "pin" }], {});
		expect(edited.current_version).toBe(2);
		const [file] = await listFiles(env, art.id, 2);
		expect(file!.size).toBe(LIMITS.maxEditBytes - 3);
	});
});
