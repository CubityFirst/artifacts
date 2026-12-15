import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { type ArtifactRow, createArtifact, previewUrl, setSharing, trashArtifact, updateArtifact } from "../src/server/artifacts.ts";
import { sessionCookieName } from "../src/server/auth.ts";
import { zipFilename } from "../src/server/content.ts";
import { randomId, sha256Hex, signToken } from "../src/server/crypto.ts";
import { ensureSchema } from "../src/server/db.ts";
import worker from "../src/server/index.ts";
import { type ZipEntry, zipLength, zipStream } from "../src/server/zip.ts";

const USER = "u_zip";
const PASSWORD = "open sesame 42";

beforeAll(async () => {
	await ensureSchema(env.DB);
	await env.DB.prepare(`INSERT OR IGNORE INTO users (id, sub, created_at, last_login_at) VALUES (?, ?, 0, 0)`)
		.bind(USER, "sub-zip")
		.run();
});

async function call(request: Request) {
	const ctx = createExecutionContext();
	const res = await worker.fetch(request as Parameters<typeof worker.fetch>[0], env, ctx);
	await waitOnExecutionContext(ctx);
	return res;
}
const content = (path: string, init?: RequestInit) => call(new Request(`${env.CONTENT_ORIGIN}${path}`, { redirect: "manual", ...init }));
const row = async (id: string) => (await env.DB.prepare(`SELECT * FROM artifacts WHERE id = ?`).bind(id).first<ArtifactRow>())!;
const pathOf = (url: string) => new URL(url).pathname;

// ---------------------------------------------------------------------------
// An unzipper written from the spec, independent of zip.ts (including its own CRC-32), so the tests check the
// format rather than agree with the writer.

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
	let c = n;
	for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
	return c >>> 0;
});
function crc32(bytes: Uint8Array): number {
	let c = 0xffffffff;
	for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

interface Unzipped {
	path: string;
	bytes: Uint8Array;
	flags: number;
	method: number;
}

/** Reads the archive through its central directory, as unzip tools do, and cross-checks every local entry. */
function unzip(zip: Uint8Array): Unzipped[] {
	const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
	const eocd = zip.byteLength - 22;
	expect(v.getUint32(eocd, true), "end of central directory").toBe(0x06054b50);
	const count = v.getUint16(eocd + 10, true);
	const cdSize = v.getUint32(eocd + 12, true);
	let at = v.getUint32(eocd + 16, true);
	expect(at + cdSize, "central directory ends at the end record").toBe(eocd);
	const out: Unzipped[] = [];
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
	for (let i = 0; i < count; i++) {
		expect(v.getUint32(at, true), "central header").toBe(0x02014b50);
		const flags = v.getUint16(at + 8, true);
		const method = v.getUint16(at + 10, true);
		const crc = v.getUint32(at + 16, true);
		const csize = v.getUint32(at + 20, true);
		const size = v.getUint32(at + 24, true);
		const nameLen = v.getUint16(at + 28, true);
		const extraLen = v.getUint16(at + 30, true);
		const commentLen = v.getUint16(at + 32, true);
		const local = v.getUint32(at + 42, true);
		const path = decoder.decode(zip.subarray(at + 46, at + 46 + nameLen));
		at += 46 + nameLen + extraLen + commentLen;

		expect(v.getUint32(local, true), `local header of ${path}`).toBe(0x04034b50);
		expect(v.getUint16(local + 6, true), `local flags of ${path}`).toBe(flags);
		const localNameLen = v.getUint16(local + 26, true);
		expect(decoder.decode(zip.subarray(local + 30, local + 30 + localNameLen))).toBe(path);
		const start = local + 30 + localNameLen + v.getUint16(local + 28, true);
		const bytes = zip.slice(start, start + csize);
		expect(crc32(bytes), `CRC-32 of ${path}`).toBe(crc);
		expect(csize, `stored size of ${path}`).toBe(size);
		// The data descriptor right after the bytes repeats CRC and sizes.
		const dd = start + csize;
		expect(v.getUint32(dd, true), `data descriptor of ${path}`).toBe(0x08074b50);
		expect([v.getUint32(dd + 4, true), v.getUint32(dd + 8, true), v.getUint32(dd + 12, true)]).toEqual([crc, csize, size]);
		out.push({ path, bytes, flags, method });
	}
	expect(at, "central directory size").toBe(eocd);
	return out;
}

async function download(path: string) {
	const res = await content(path);
	expect(res.status).toBe(200);
	expect(res.headers.get("content-type")).toBe("application/zip");
	const zip = new Uint8Array(await res.arrayBuffer());
	return { res, zip, files: unzip(zip) };
}

const text = (s: string) => new TextEncoder().encode(s);
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.byteLength === b.byteLength && a.every((x, i) => x === b[i]);
/** Deterministic bytes that aren't text, so a wrong offset or a re-encoding shows. */
function binary(n: number, seed = 1): Uint8Array {
	const out = new Uint8Array(n);
	let x = seed;
	for (let i = 0; i < n; i++) out[i] = (x = (x * 1103515245 + 12345) >>> 0) >>> 24;
	return out;
}
const base64 = (bytes: Uint8Array) => {
	let s = "";
	for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(s);
};

// ---------------------------------------------------------------------------

describe("the zip writer", () => {
	it("computes the CRC-32 the spec defines", () => {
		expect(crc32(text("123456789"))).toBe(0xcbf43926);
	});

	it("knows the archive's size before reading anything, and writes exactly that much", async () => {
		const files = [
			{ name: "a.txt", bytes: text("hello") },
			{ name: "empty", bytes: new Uint8Array() },
			{ name: "dir/ü ñ 日本.bin", bytes: binary(70_000) },
		];
		let opened = 0;
		const entries: ZipEntry[] = files.map((f) => ({
			name: f.name,
			size: f.bytes.byteLength,
			modified: Date.UTC(2026, 11, 15, 13, 45, 30),
			open: async () => {
				opened++;
				// Many small chunks, so the CRC has to carry across them.
				const split = new TransformStream<Uint8Array, Uint8Array>({
					transform(chunk, out) {
						for (let i = 0; i < chunk.length; i += 1000) out.enqueue(chunk.subarray(i, i + 1000));
					},
				});
				return new Blob([f.bytes]).stream().pipeThrough(split);
			},
		}));
		const length = zipLength(entries);
		const stream = zipStream(entries);
		expect(opened, "nothing is read before the download is").toBe(0);
		const zip = new Uint8Array(await new Response(stream).arrayBuffer());
		expect(zip.byteLength).toBe(length);
		const out = unzip(zip);
		expect(out.map((f) => f.path)).toEqual(files.map((f) => f.name));
		for (const [i, f] of out.entries()) {
			expect(sameBytes(f.bytes, files[i]!.bytes), f.path).toBe(true);
			expect(f.method, "stored").toBe(0);
			expect(f.flags & 0x0808, "data descriptor and UTF-8 flags").toBe(0x0808);
		}
		// 2026-12-15 13:45:30 UTC in MS-DOS format.
		const v = new DataView(zip.buffer);
		expect(v.getUint16(10, true)).toBe((13 << 11) | (45 << 5) | 15);
		expect(v.getUint16(12, true)).toBe((46 << 9) | (12 << 5) | 15);
	});

	it("opens one file at a time, only as the reader asks for more", async () => {
		const opened: string[] = [];
		const entries: ZipEntry[] = ["a", "b", "c"].map((name) => ({
			name,
			size: 3,
			modified: 0,
			open: async () => {
				opened.push(name);
				return new Blob([name.repeat(3)]).stream();
			},
		}));
		const reader = zipStream(entries).getReader();
		await reader.read(); // a's header
		expect(opened).toEqual(["a"]);
		await reader.read(); // a's bytes
		await reader.read(); // a's descriptor
		expect(opened).toEqual(["a"]);
		await reader.cancel();
	});

	it("never stores a drive letter, as the spec requires", async () => {
		const entries: ZipEntry[] = ["C:/reports/a.txt", "d:", "notes/C:/b.txt", "ab:/c.txt"].map((name) => ({
			name,
			size: 1,
			modified: 0,
			open: async () => new Blob(["x"]).stream(),
		}));
		const zip = new Uint8Array(await new Response(zipStream(entries)).arrayBuffer());
		expect(zip.byteLength).toBe(zipLength(entries));
		expect(unzip(zip).map((f) => f.path)).toEqual(["C_/reports/a.txt", "d_", "notes/C:/b.txt", "ab:/c.txt"]);
	});

	it("closes the file it was opening when the client goes away", async () => {
		let release!: (s: ReadableStream<Uint8Array>) => void;
		let fileCancelled = false;
		const file = new ReadableStream<Uint8Array>({ cancel: () => void (fileCancelled = true) });
		const entries: ZipEntry[] = [{ name: "a", size: 1, modified: 0, open: () => new Promise((r) => (release = r)) }];
		const reader = zipStream(entries).getReader();
		const pending = reader.read().catch(() => {});
		await new Promise((r) => setTimeout(r, 0));
		await reader.cancel();
		release(file);
		await pending;
		await new Promise((r) => setTimeout(r, 0));
		expect(fileCancelled).toBe(true);
		expect(file.locked).toBe(false);
	});

	it("closes a file that turns out longer than expected", async () => {
		let fileCancelled = false;
		const file = new ReadableStream<Uint8Array>({
			pull: (c) => c.enqueue(text("too long")),
			cancel: () => void (fileCancelled = true),
		});
		const entries: ZipEntry[] = [{ name: "a", size: 3, modified: 0, open: async () => file }];
		await expect(new Response(zipStream(entries)).arrayBuffer()).rejects.toThrow(/longer than expected/);
		expect(fileCancelled).toBe(true);
	});

	it("fails the download rather than write a file with the wrong length or no contents", async () => {
		const entry = (bytes: Uint8Array | null, size: number): ZipEntry => ({
			name: "f",
			size,
			modified: 0,
			open: async () => (bytes ? new Blob([bytes]).stream() : null),
		});
		for (const e of [entry(text("abc"), 4), entry(text("abcde"), 4), entry(null, 4)]) {
			await expect(new Response(zipStream([e])).arrayBuffer()).rejects.toThrow();
		}
	});

	it("refuses an archive that would need ZIP64", () => {
		const big = (size: number): ZipEntry => ({ name: "x", size, modified: 0, open: async () => null });
		expect(() => zipLength([big(2 ** 31), big(2 ** 31)])).toThrow(/too large/);
		expect(() => zipLength(Array.from({ length: 65_536 }, () => big(0)))).toThrow(/Too many/);
	});
});

describe("downloading an artifact as a .zip", () => {
	it("contains every file of the version, at its path, byte for byte", async () => {
		const png = binary(5000, 7);
		const large = binary(3 * 1024 * 1024 + 17, 3);
		const art = await createArtifact(env, USER, {
			title: "Site",
			files: [
				{ path: "index.html", content: "<h1>Hi</h1>" },
				{ path: "img/logo.png", content: base64(png), encoding: "base64" },
				{ path: "data/big.bin", content: base64(large), encoding: "base64" },
				{ path: "docs/café notes.md", content: "# Ça va" },
				{ path: "copy.html", content: "<h1>Hi</h1>" }, // same bytes as index.html: one blob, two entries
			],
			visibility: "link",
		});
		const { res, zip, files } = await download(`/${art.slug}/?zip=1`);
		expect(res.headers.get("content-length")).toBe(String(zip.byteLength));
		expect(files.map((f) => f.path)).toEqual(["copy.html", "data/big.bin", "docs/café notes.md", "img/logo.png", "index.html"]);
		const byPath = Object.fromEntries(files.map((f) => [f.path, f.bytes]));
		expect(byPath["index.html"]).toEqual(text("<h1>Hi</h1>"));
		expect(byPath["copy.html"]).toEqual(text("<h1>Hi</h1>"));
		expect(byPath["img/logo.png"]).toEqual(png);
		// Compared directly: toEqual walks a 3 MB array element by element, far too slowly.
		expect(sameBytes(byPath["data/big.bin"]!, large), "data/big.bin").toBe(true);
		expect(byPath["docs/café notes.md"]).toEqual(text("# Ça va"));
	});

	it("names the download after the title, made safe, with a UTF-8 and an ASCII name", async () => {
		const art = await createArtifact(env, USER, {
			title: 'Q3 "plan": ünïcode/notes?',
			files: [{ path: "a.txt", content: "a" }],
			visibility: "link",
		});
		const res = await content(`/${art.slug}/?zip=1`);
		const disposition = res.headers.get("content-disposition")!;
		expect(disposition).toBe(
			`attachment; filename="Q3 plan _n_code notes.zip"; filename*=UTF-8''Q3%20plan%20%C3%BCn%C3%AFcode%20notes.zip`,
		);
		await res.body?.cancel();

		expect(zipFilename("Report")).toBe("Report.zip");
		expect(zipFilename("  ..  ")).toBe("artifact.zip");
		expect(zipFilename("a\r\nContent-Type: text/html")).toBe("a Content-Type text html.zip");
		expect(zipFilename("evil‮gpj.exe")).toBe("evil gpj.exe.zip");
		expect(zipFilename("CON")).toBe("_CON.zip");
		expect(zipFilename("com¹")).toBe("_com¹.zip");
		expect(zipFilename("LPT3.backup")).toBe("_LPT3.backup.zip");
		expect(zipFilename("Console")).toBe("Console.zip");
		expect(zipFilename("trailing dots...")).toBe("trailing dots.zip");
		expect(zipFilename("x".repeat(300))).toBe(`${"x".repeat(100)}.zip`);
		expect(zipFilename("日本語のレポート")).toBe("日本語のレポート.zip");

		// A title cut at 200 UTF-16 units can end in half an emoji, which encodeURIComponent refuses.
		expect(zipFilename("x \uD83D")).toBe("x \uFFFD.zip");
		// End to end the download still works (the local D1 already replaces the half on the way back).
		const halved = await createArtifact(env, USER, {
			title: `x${"/".repeat(198)}🚀`,
			files: [{ path: "a.txt", content: "a" }],
			visibility: "link",
		});
		const res2 = await content(`/${halved.slug}/?zip=1`);
		expect(res2.status).toBe(200);
		expect(res2.headers.get("content-disposition")).toMatch(/^attachment; filename="x _+\.zip"; filename\*=UTF-8''x%20(%EF%BF%BD)+\.zip$/);
		await res2.body?.cancel();
	});

	it("gives the version a token pins, and the current one otherwise", async () => {
		const v1 = await createArtifact(env, USER, { files: [{ path: "a.txt", content: "one" }] });
		const v2 = await updateArtifact(env, USER, v1.id, { files: [{ path: "b.txt", content: "two" }], replace_all: true });
		expect(v2.current_version).toBe(2);

		const old = await download(`${pathOf(await previewUrl(env, v2, 1))}?zip=1`);
		expect(old.files.map((f) => [f.path, new TextDecoder().decode(f.bytes)])).toEqual([["a.txt", "one"]]);
		const latest = await download(`${pathOf(await previewUrl(env, v2))}?zip=1`);
		expect(latest.files.map((f) => [f.path, new TextDecoder().decode(f.bytes)])).toEqual([["b.txt", "two"]]);

		// A version that doesn't exist is not found, not an empty archive.
		const missing = await previewUrl(env, v2, 9);
		expect((await content(`${pathOf(missing)}?zip=1`)).status).toBe(404);
	});

	it("is what the dashboard's Download button links to, for the version on screen", async () => {
		const art = await createArtifact(env, USER, { files: [{ path: "a.txt", content: "one" }] });
		await updateArtifact(env, USER, art.id, { files: [{ path: "b.txt", content: "two" }] });
		const get = async (url: string) => (await download(pathOf(url) + new URL(url).search)).files.map((f) => f.path);
		const old = await apiDetail(art.id, 1);
		// Pinned even for the current version, so publishing while the page is open doesn't change the download.
		const current = await apiDetail(art.id);
		await updateArtifact(env, USER, art.id, { files: [{ path: "c.txt", content: "three" }] });
		expect(await get(old.zip_url)).toEqual(["a.txt"]);
		expect(await get(current.zip_url)).toEqual(["a.txt", "b.txt"]);
		expect(await get((await apiDetail(art.id)).zip_url)).toEqual(["a.txt", "b.txt", "c.txt"]);
	});

	it("answers HEAD with the size and no body, and refuses POST", async () => {
		const art = await createArtifact(env, USER, { files: [{ path: "a.txt", content: "abc" }], visibility: "link" });
		const head = await content(`/${art.slug}/?zip=1`, { method: "HEAD" });
		expect(head.status).toBe(200);
		expect(head.headers.get("content-length")).toBe(String(30 + 5 + 3 + 16 + 46 + 5 + 22));
		expect(head.body).toBeNull();
		const preview = pathOf(await previewUrl(env, art));
		expect((await content(`${preview}?zip=1`, { method: "POST" })).status).toBe(405);
	});

	it("links to the zip from text viewers when the artifact has other files", async () => {
		const many = await createArtifact(env, USER, {
			files: [
				{ path: "README.md", content: "# Read me" },
				{ path: "src/main.ts", content: "export {}" },
			],
			visibility: "link",
		});
		const nav = { headers: { "sec-fetch-dest": "document" } };
		for (const path of [`/${many.slug}/`, `/${many.slug}/src/main.ts`]) {
			const html = await (await content(path, nav)).text();
			expect(html, path).toContain(`href="/${many.slug}/?zip=1"`);
		}
		const one = await createArtifact(env, USER, { files: [{ path: "README.md", content: "# Alone" }], visibility: "link" });
		expect(await (await content(`/${one.slug}/`, nav)).text()).not.toContain("zip=1");
	});
});

/** The dashboard's API response for an artifact, signed in as USER. */
async function apiDetail(id: string, version?: number): Promise<{ zip_url: string; preview_url: string }> {
	const cookie = randomId(32);
	await env.DB.prepare(`INSERT INTO sessions (id_hash, user_id, claims, created_at, expires_at) VALUES (?, ?, '{}', ?, ?)`)
		.bind(await sha256Hex(cookie), USER, Date.now(), Date.now() + 60_000)
		.run();
	const res = await call(
		new Request(`${env.APP_ORIGIN}/api/artifacts/${id}${version ? `?version=${version}` : ""}`, {
			headers: { cookie: `${sessionCookieName(env)}=${cookie}` },
		}),
	);
	expect(res.status).toBe(200);
	return res.json();
}

describe("who can download the zip", () => {
	/**
	 * The zip must be available exactly when the artifact's own page is: same status, and a zip only when
	 * the page itself would be served (not, for instance, the password form).
	 */
	async function expectSameAccess(base: string, status: number) {
		const page = await content(base);
		const zip = await content(`${base}?zip=1`);
		expect(page.status, `page at ${base}`).toBe(status);
		expect(zip.status, `zip at ${base}`).toBe(status);
		if (status === 200 && page.headers.get("content-type")?.startsWith("text/html") && !(await page.text()).includes('name="password"')) {
			expect(zip.headers.get("content-type")).toBe("application/zip");
		} else {
			expect(zip.headers.get("content-type")).not.toBe("application/zip");
		}
		await zip.body?.cancel();
	}

	const files = [
		{ path: "index.html", content: "<p>secret</p>" },
		{ path: "b.txt", content: "b" },
	];

	it("follows visibility", async () => {
		const art = await createArtifact(env, USER, { files, visibility: "link" });
		await expectSameAccess(`/${art.slug}/`, 200);
		await setSharing(env, USER, art.id, { visibility: "private" });
		await expectSameAccess(`/${art.slug}/`, 404);
		// The owner's preview still works for a private artifact.
		await expectSameAccess(pathOf(await previewUrl(env, await row(art.id))), 200);
	});

	it("stops when the share link expires", async () => {
		const art = await createArtifact(env, USER, { files, visibility: "link" });
		await env.DB.prepare(`UPDATE artifacts SET expires_at = ? WHERE id = ?`).bind(Date.now() - 1000, art.id).run();
		await expectSameAccess(`/${art.slug}/`, 410);
	});

	it("needs the password, and ends with the share's expiry once unlocked", async () => {
		const art = await createArtifact(env, USER, { files, visibility: "password", password: PASSWORD });
		// The share link shows the password form for the zip too, never the archive.
		await expectSameAccess(`/${art.slug}/`, 200);
		const unlocked = await content(`/${art.slug}/`, { method: "POST", body: new URLSearchParams({ password: PASSWORD }) });
		const base = pathOf(unlocked.headers.get("location")!);
		await expectSameAccess(base, 200);
		expect((await download(`${base}?zip=1`)).files.map((f) => f.path)).toEqual(["b.txt", "index.html"]);

		// Opening the zip link of a protected share asks for the password, then downloads the zip.
		const gate = await (await content(`/${art.slug}/?zip=1`)).text();
		expect(gate).toContain(`action="/${art.slug}/?zip=1"`);
		const viaZip = await content(`/${art.slug}/?zip=1`, { method: "POST", body: new URLSearchParams({ password: PASSWORD }) });
		const location = new URL(viaZip.headers.get("location")!);
		expect(location.search).toBe("?zip=1");
		expect((await download(location.pathname + location.search)).files.map((f) => f.path)).toEqual(["b.txt", "index.html"]);
		// Only at the root, as for every other link: on a file, ?zip means nothing.
		expect(await (await content(`/${art.slug}/b.txt?zip=1`)).text()).toContain(`action="/${art.slug}/"`);

		await env.DB.prepare(`UPDATE artifacts SET expires_at = ? WHERE id = ?`).bind(Date.now() - 1000, art.id).run();
		await expectSameAccess(base, 410);
		// The owner's preview is not a share and keeps working.
		await expectSameAccess(pathOf(await previewUrl(env, await row(art.id))), 200);
	});

	it("ends with the share epoch", async () => {
		const art = await createArtifact(env, USER, { files, visibility: "password", password: PASSWORD });
		const unlocked = await content(`/${art.slug}/`, { method: "POST", body: new URLSearchParams({ password: PASSWORD }) });
		const base = pathOf(unlocked.headers.get("location")!);
		const preview = pathOf(await previewUrl(env, art));
		await expectSameAccess(base, 200);
		await setSharing(env, USER, art.id, { regenerate_link: true });
		await expectSameAccess(base, 410);
		await expectSameAccess(preview, 410);
		await expectSameAccess(`/${art.slug}/`, 404); // the old slug is gone
	});

	it("refuses expired and forged tokens", async () => {
		const art = await createArtifact(env, USER, { files });
		const expired = await signToken(env.SESSION_SECRET, { a: art.id, v: 0, s: art.share_epoch, e: Date.now() - 1000 });
		await expectSameAccess(`/t/${expired}/`, 410);
		const forged = await signToken("not-the-secret", { a: art.id, v: 0, s: art.share_epoch, e: Date.now() + 60_000 });
		await expectSameAccess(`/t/${forged}/`, 410);
	});

	it("is gone once the artifact is in trash", async () => {
		const art = await createArtifact(env, USER, { files, visibility: "link" });
		const preview = pathOf(await previewUrl(env, art));
		await trashArtifact(env, USER, art.id);
		await expectSameAccess(`/${art.slug}/`, 404);
		await expectSameAccess(preview, 404);
	});
});
