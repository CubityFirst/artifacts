import { type ArtifactRow, type ContentToken, type FileRow, blobKey, listFiles } from "./artifacts.ts";
import { signToken, verifyPassword, verifyToken } from "./crypto.ts";
import { kindFor } from "./mime.ts";
import {
	MAX_MARKDOWN_BYTES,
	MAX_PREVIEW_BYTES,
	renderCode,
	renderMarkdown,
	renderMedia,
	renderMessage,
	renderPasswordGate,
	renderTooLarge,
} from "./render.ts";
import { beginAttempt, recordFailure, recordSuccess } from "./throttle.ts";
import { pdfPage } from "./thumbnails.ts";
import { zipLength, zipStream } from "./zip.ts";

/**
 * The content origin. It never sets cookies: access is either a public slug URL
 * (/<slug>/...) or a signed capability URL (/t/<token>/...), which is how owners
 * preview private artifacts and how visitors continue after entering a password.
 *
 * `<base>/?zip=1` downloads the whole artifact as a .zip. It is handled after exactly the same access checks
 * as the files themselves, so a zip is available precisely when the artifact's entry page would be.
 */
export async function handleContent(request: Request, env: Env): Promise<Response> {
	const url = new URL(request.url);
	if (request.method !== "GET" && request.method !== "HEAD" && request.method !== "POST") {
		return new Response("Method not allowed", { status: 405 });
	}
	if (url.pathname === "/" || url.pathname === "") {
		return renderMessage("Artifacts", "This address hosts shared pages. Open the full link you were sent to view one.", 404);
	}
	if (url.pathname === "/robots.txt") return new Response("User-agent: *\nDisallow: /\n", { headers: { "content-type": "text/plain" } });

	const segments = url.pathname.split("/");
	// ["", "t", token, ...rest] or ["", slug, ...rest]
	if (segments[1] === "t" && segments[2]) {
		const base = `/t/${segments[2]}/`;
		if (segments.length === 3) return Response.redirect(`${url.origin}${base}${url.search}`, 301);
		const token = await verifyToken<ContentToken>(env.SESSION_SECRET, segments[2]);
		// Capability links are short-lived by design (2h previews, 12h after a password). Say so, and point back to the
		// durable share link instead of blaming the owner.
		if (!token || token.e < Date.now()) {
			return renderMessage(
				"This link has timed out",
				"Pages opened this way only stay open for a while. Open the share link again, or reopen the preview from your dashboard.",
				410,
			);
		}
		const path = rest(segments, 3);
		// Trashed artifacts are gone here, exactly as if they had been deleted.
		// `prefetched` must not be looked at until every check below has passed. A link to a set version gets none:
		// what is prefetched is always the current version's file.
		const { art, prefetched } = await loadArtifact(env, "id", token.a, token.v ? null : pathToPrefetch(request, url, path));
		if (!art) return renderMessage("Nothing here", "This link may be mistyped, or the owner stopped sharing it.", 404);
		if (art.share_epoch !== token.s) return renderMessage("Link expired", "Ask the owner for a new link.", 410);
		// A link unlocked with the password ends when the share does, even if the owner set that expiry afterwards.
		if (token.p && art.expires_at !== null && art.expires_at <= Date.now()) {
			return renderMessage("This link has expired", "The owner set it to stop working. Ask them for a new link if you still need it.", 410);
		}
		return serve(request, env, art, token.v || art.current_version, path, prefetched, {
			privateCache: true,
			base,
			compare: token.c === 1,
		});
	}

	const slug = segments[1];
	if (!/^[0-9A-Za-z]{6,32}$/.test(slug)) {
		return renderMessage("Nothing here", "This link may be mistyped, or the owner stopped sharing it.", 404);
	}
	if (segments.length === 2) return Response.redirect(`${url.origin}/${slug}/${url.search}`, 301);
	const path = rest(segments, 2);
	// As above: `prefetched` must not be looked at until every check below has passed.
	const { art, prefetched } = await loadArtifact(env, "slug", slug, pathToPrefetch(request, url, path));
	if (!art || art.visibility === "private") {
		return renderMessage("Nothing here", "This link may be mistyped, or the owner stopped sharing it.", 404);
	}
	if (art.expires_at !== null && art.expires_at <= Date.now()) {
		return renderMessage("This link has expired", "The owner set it to stop working. Ask them for a new link if you still need it.", 410);
	}
	if (art.visibility === "password") {
		// A zip link carries through the password form, so the archive downloads once the password is in.
		const then = url.searchParams.has("zip") && rest(segments, 2) === "" ? "?zip=1" : "";
		const action = `/${slug}/${then}`;
		if (request.method === "POST") {
			const form = await request.formData().catch(() => null);
			const password = form?.get("password");
			if (typeof password !== "string" || !art.password_hash) {
				return renderPasswordGate(action, "That password isn't right.");
			}
			// Throttle before hashing: a blocked guess costs one D1 query, not a PBKDF2 run.
			const attempt = await beginAttempt(env, art.id, request.headers.get("cf-connecting-ip") ?? "unknown");
			if (!attempt.allowed) {
				const seconds = Math.ceil(attempt.retryAfterMs / 1000);
				const minutes = Math.ceil(seconds / 60);
				return renderPasswordGate(
					action,
					`Too many attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`,
					{ status: 429, headers: { "retry-after": String(seconds) } },
				);
			}
			if (!(await verifyPassword(password, art.password_hash))) {
				await recordFailure(env, attempt);
				return renderPasswordGate(action, "That password isn't right.");
			}
			await recordSuccess(env, attempt);
			const token = await signToken(env.SESSION_SECRET, {
				a: art.id,
				v: 0,
				s: art.share_epoch,
				e: Math.min(Date.now() + 12 * 60 * 60 * 1000, art.expires_at ?? Number.POSITIVE_INFINITY),
				p: 1,
			} satisfies ContentToken);
			return Response.redirect(`${url.origin}/t/${token}/${then}`, 303);
		}
		return renderPasswordGate(action);
	}
	if (request.method === "POST") return new Response("Method not allowed", { status: 405 });
	return serve(request, env, art, art.current_version, path, prefetched, {
		privateCache: false,
		base: `/${slug}/`,
		compare: false,
	});
}

/** The current version's file, read along with the artifact. null = there is no such file; undefined = not read. */
type Prefetched = FileRow | null | undefined;

/** The path to read along with the artifact ("" for its entry page), or null if this isn't a GET or HEAD of a file. */
function pathToPrefetch(request: Request, url: URL, path: string): string | null {
	if (request.method !== "GET" && request.method !== "HEAD") return null;
	return path === "" && url.searchParams.has("zip") ? null : path;
}

/**
 * Finds an artifact that isn't in trash and, unless `path` is null, that file of its current version in the same
 * D1 trip. This decides nothing about access: the caller checks `art` first, and only then uses `prefetched`.
 */
async function loadArtifact(
	env: Env,
	by: "id" | "slug",
	key: string,
	path: string | null,
): Promise<{ art: ArtifactRow | null; prefetched: Prefetched }> {
	const artifact = env.DB.prepare(`SELECT * FROM artifacts WHERE ${by} = ? AND deleted_at IS NULL`).bind(key);
	if (path === null) return { art: await artifact.first<ArtifactRow>(), prefetched: undefined };
	const isEntry = path === "";
	const file = env.DB.prepare(
		`SELECT f.* FROM artifacts a JOIN artifact_files f ON f.artifact_id = a.id AND f.version = a.current_version
		WHERE a.${by} = ? AND a.deleted_at IS NULL AND f.path = ${isEntry ? "a.entry" : "?"}`,
	).bind(...(isEntry ? [key] : [key, path]));
	const [arts, files] = await env.DB.batch([artifact, file]);
	return { art: (arts.results[0] as ArtifactRow | undefined) ?? null, prefetched: (files.results[0] as FileRow | undefined) ?? null };
}

interface ServeOptions {
	privateCache: boolean;
	/** The artifact's root on this origin, `/<slug>/` or `/t/<token>/`. */
	base: string;
	/** Opened by the dashboard's compare view (a `/t/` link signed with `c`): web pages get the scroll-sync script. */
	compare: boolean;
}

/** Past the access checks: the zip of the whole artifact at its root, otherwise a file. */
function serve(
	request: Request,
	env: Env,
	art: ArtifactRow,
	version: number,
	path: string,
	prefetched: Prefetched,
	opts: ServeOptions,
) {
	if (path === "" && new URL(request.url).searchParams.has("zip")) return serveZip(request, env, art, version, opts);
	return serveFile(request, env, art, version, path, prefetched, opts);
}

function rest(segments: string[], from: number): string {
	return segments.slice(from).map(decodeSegment).join("/");
}

function decodeSegment(s: string): string {
	try {
		return decodeURIComponent(s);
	} catch {
		return s;
	}
}

const COMMON_HEADERS = {
	"x-content-type-options": "nosniff",
	"x-robots-tag": "noindex, nofollow",
	// Capability URLs must not leak to third parties through the Referer header.
	"referrer-policy": "no-referrer",
};

async function serveFile(
	request: Request,
	env: Env,
	art: ArtifactRow,
	version: number,
	path: string,
	prefetched: Prefetched,
	opts: ServeOptions,
): Promise<Response> {
	const url = new URL(request.url);
	const isEntry = path === "";
	let entry = art.entry;
	if (isEntry && version !== art.current_version) {
		// Each version keeps its own entry; an old version may open a file the current one no longer has.
		const row = await env.DB.prepare(`SELECT entry FROM artifact_versions WHERE artifact_id = ? AND version = ?`)
			.bind(art.id, version)
			.first<{ entry: string }>();
		if (!row) return renderMessage("Not found", "This version of the artifact doesn't exist.", 404);
		entry = row.entry;
	}
	const wanted = isEntry ? entry : path;
	let file = prefetched === undefined ? await findFile(env, art.id, version, wanted) : prefetched;
	if (!file && (path === "" || path.endsWith("/") || !path.split("/").pop()!.includes("."))) {
		file = await findFile(env, art.id, version, `${path.replace(/\/$/, "")}/index.html`.replace(/^\//, ""));
	}
	if (!file) return renderMessage("Not found", `No file "${wanted}" in this artifact.`, 404);
	// An HTML entry inside a folder must load from its own URL so its relative links resolve.
	if (isEntry && file.path.includes("/") && kindFor(file.path, file.content_type) === "html") {
		return Response.redirect(new URL(file.path.split("/").map(encodeURIComponent).join("/") + url.search, url).href, 302);
	}
	// Relative URL of the raw bytes, from wherever this response is being served. Off the entry it is the request's own
	// last segment, re-encoded: a hand-typed /slug/logs%2Fa.txt finds logs/a.txt, and its links must stay at that URL
	// rather than resolve to /slug/a.txt. Re-encoding also keeps a segment like "x:y.md" from reading as a URL scheme.
	const rawHref = `${isEntry ? file.path.split("/").map(encodeURIComponent).join("/") : encodeURIComponent(decodeSegment(url.pathname.split("/").pop()!))}?raw=1`;

	const raw = url.searchParams.has("raw");
	const download = url.searchParams.has("download");
	const dest = request.headers.get("sec-fetch-dest");
	const navigating = dest === "document" || dest === "iframe" || (dest === null && isEntry);
	const kind = kindFor(file.path, file.content_type);
	const cacheControl = opts.privateCache ? "private, no-cache" : "public, no-cache";

	// The page gallery thumbnails photograph for a PDF (thumbnails.ts): page 1 drawn by pdf.js. It runs here, on the
	// artifact's own origin, because headless Chrome can't show PDFs and pdf.js's worker won't start on about:blank.
	if (!raw && !download && navigating && isEntry && kind === "pdf" && url.searchParams.get("thumbnail") === "pdf") {
		return new Response(request.method === "HEAD" ? null : pdfPage(rawHref), {
			headers: { ...COMMON_HEADERS, "content-type": "text/html; charset=utf-8", "cache-control": cacheControl },
		});
	}

	// Viewer pages for anything a browser wouldn't present nicely on its own.
	if (!raw && !download && navigating) {
		const viewer =
			kind === "markdown" || kind === "code" || kind === "text" || kind === "data"
				? "text"
				: isEntry && (kind === "image" || kind === "video" || kind === "audio" || kind === "file")
					? "media"
					: null;
		if (viewer) {
			let html: string;
			if (viewer === "media") {
				html = renderMedia(art.title, kind, file.path, file.content_type, rawHref, file.size);
			} else if (file.size > MAX_PREVIEW_BYTES) {
				// Decided from the stored size, before the body is fetched: rendering a big file could run the Worker out of memory.
				html = renderTooLarge(art.title, file.path, file.size, rawHref);
			} else {
				// Text viewers offer the whole artifact next to the single file, when there is more than that one file.
				const fileCount =
					version === art.current_version
						? art.file_count
						: ((
								await env.DB.prepare(`SELECT file_count FROM artifact_versions WHERE artifact_id = ? AND version = ?`)
									.bind(art.id, version)
									.first<{ file_count: number }>()
							)?.file_count ?? 0);
				const zipHref = fileCount > 1 ? `${opts.base}?zip=1` : undefined;
				const obj = await env.FILES.get(blobKey(art.id, file.sha256));
				if (!obj) return renderMessage("Missing", "This file's contents are missing.", 404);
				const text = await obj.text();
				// Long Markdown shows as source: parsing it takes many times more memory than escaping it does.
				html =
					kind === "markdown" && file.size <= MAX_MARKDOWN_BYTES
						? renderMarkdown(art.title, text, file.path, rawHref, zipHref)
						: renderCode(art.title, file.path, text, rawHref, zipHref);
			}
			if (opts.compare) html += compareScript(env);
			return new Response(request.method === "HEAD" ? null : html, {
				headers: { ...COMMON_HEADERS, "content-type": "text/html; charset=utf-8", "cache-control": cacheControl },
			});
		}
	}

	// A web page in the compare view gets the scroll script appended. The bytes differ from the stored file, so
	// this skips the etag and range handling below. The page streams through rather than being read into memory,
	// since web pages have no size cap.
	if (opts.compare && kind === "html" && navigating && !raw && !download) {
		const headers = { ...COMMON_HEADERS, "content-type": file.content_type, "cache-control": cacheControl };
		if (request.method === "HEAD") return new Response(null, { headers });
		const obj = await env.FILES.get(blobKey(art.id, file.sha256));
		if (!obj) return renderMessage("Missing", "This file's contents are missing.", 404);
		const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
		const script = new TextEncoder().encode(compareScript(env));
		// A failed read aborts `writable`, which errors the response rather than ending it early as if complete; a
		// closed tab cancels the read. Either way there's nothing left to do, hence the empty catch.
		obj.body
			.pipeTo(writable, { preventClose: true })
			.then(async () => {
				const writer = writable.getWriter();
				await writer.write(script);
				await writer.close();
			})
			.catch(() => {});
		return new Response(readable, { headers });
	}

	const etag = `"${file.sha256}"`;
	const headers = new Headers({
		...COMMON_HEADERS,
		"content-type": file.content_type,
		"cache-control": cacheControl,
		etag,
		"accept-ranges": "bytes",
	});
	if (download) {
		const name = file.path.split("/").pop()!;
		headers.set("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
	}
	// Dashboard thumbnails run in sandboxed frames with no origin of their own, so every fetch a page makes for
	// its own files is cross-origin there. Nothing here is protected by cookies; the URL is the only credential.
	headers.set("access-control-allow-origin", "*");
	if (request.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });

	const range = request.headers.get("range");
	const obj = await env.FILES.get(blobKey(art.id, file.sha256), range ? { range: request.headers } : undefined);
	if (!obj) return renderMessage("Missing", "This file's contents are missing.", 404);
	if (range && obj.range && "offset" in obj.range) {
		const offset = obj.range.offset ?? 0;
		const length = obj.range.length ?? file.size - offset;
		headers.set("content-range", `bytes ${offset}-${offset + length - 1}/${file.size}`);
		headers.set("content-length", String(length));
		return new Response(request.method === "HEAD" ? null : obj.body, { status: 206, headers });
	}
	headers.set("content-length", String(file.size));
	return new Response(request.method === "HEAD" ? null : obj.body, { headers });
}

/**
 * The whole artifact version as a .zip, streamed from R2 one file at a time (see zip.ts). The file list is read
 * once up front, so the archive is one consistent version even if a new one is published mid-download.
 */
async function serveZip(request: Request, env: Env, art: ArtifactRow, version: number, opts: ServeOptions): Promise<Response> {
	if (request.method !== "GET" && request.method !== "HEAD") {
		return new Response("Method not allowed", { status: 405, headers: { ...COMMON_HEADERS, allow: "GET, HEAD" } });
	}
	const row = await env.DB.prepare(`SELECT created_at FROM artifact_versions WHERE artifact_id = ? AND version = ?`)
		.bind(art.id, version)
		.first<{ created_at: number }>();
	if (!row) return renderMessage("Not found", "This version of the artifact doesn't exist.", 404);
	const files = await listFiles(env, art.id, version);
	const entries = files.map((f) => ({
		name: f.path,
		size: f.size,
		// Files don't keep their own times; the version's publish time is when these bytes became this version.
		modified: row.created_at,
		open: async () => (await env.FILES.get(blobKey(art.id, f.sha256)))?.body ?? null,
	}));
	const length = zipLength(entries);
	const headers = new Headers({
		...COMMON_HEADERS,
		"content-type": "application/zip",
		"content-disposition": attachment(zipFilename(art.title)),
		"cache-control": opts.privateCache ? "private, no-cache" : "public, no-cache",
		// Known before any file is read, so browsers can show the download's progress.
		"content-length": String(length),
	});
	if (request.method === "HEAD") return new Response(null, { headers });
	// FixedLengthStream holds the body to that length: the download fails rather than end short or run over
	// if the archive somehow doesn't come out at the computed size.
	return new Response(zipStream(entries).pipeThrough(new FixedLengthStream(length)), { headers });
}

/**
 * The artifact's title as a download name: no path separators, characters Windows refuses, control or
 * bidirectional-override characters (which can disguise an extension), or trailing dots; at most 100 characters.
 */
export function zipFilename(title: string): string {
	// Titles are cut at 200 UTF-16 units, which can split an emoji and leave half of it, a lone surrogate that
	// encodeURIComponent refuses. toWellFormed turns it into U+FFFD.
	let name = title
		.toWellFormed()
		.normalize("NFC")
		.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>:"/\\|?*]+/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
	name = Array.from(name).slice(0, 100).join("").replace(/^[. ]+|[. ]+$/g, "");
	// Device names that Windows won't let a file have, with or without an extension. It reads ¹²³ as digits here.
	if (/^(con|prn|aux|nul|com[\d¹²³]|lpt[\d¹²³])(\.|$)/i.test(name)) name = `_${name}`;
	return `${name || "artifact"}.zip`;
}

/** Content-Disposition for a download: a UTF-8 name for current browsers, and an ASCII stand-in for the rest. */
function attachment(name: string): string {
	const ascii = name.replace(/[^\x20-\x7e]|[%"\\]/g, "_");
	const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
	return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

async function findFile(env: Env, artifactId: string, version: number, path: string): Promise<FileRow | null> {
	return env.DB.prepare(`SELECT * FROM artifact_files WHERE artifact_id = ? AND version = ? AND path = ?`)
		.bind(artifactId, version, path)
		.first<FileRow>();
}

/**
 * Scroll sync for the dashboard's compare view. The dashboard and the content origin are different origins, so it
 * can't read or set a framed page's scroll position; this script, running inside the page, does both over
 * postMessage, and only talks to the dashboard's origin.
 *
 * It is appended after the document instead of being spliced into <head> or <body>: the bytes stay untouched
 * (whatever their charset), browsers parse trailing content into <body>, and the script is pure ASCII. A page
 * whose own Content-Security-Policy forbids inline scripts won't run it, and only the window's scroll is synced,
 * not scrolling inside an element; the dashboard says so when a page doesn't answer.
 *
 * It doesn't report the scroll that applying a received position causes, so the frames don't echo each other (a
 * shorter page clamps the position, and echoing that back would pull the longer one up). Only that one position is
 * skipped, so the reader's own scrolling right afterwards still gets through. It does answer with where it ended up
 * ("at"), which the dashboard stores without passing on. Before the page goes away (a link
 * followed inside the frame), it says so, so the dashboard doesn't keep counting on a page that may not answer.
 */
export function compareScript(env: Env): string {
	const origin = JSON.stringify(new URL(env.APP_ORIGIN).origin).replace(/</g, "\\u003c");
	const js = [
		`const P=window.parent,O=${origin};if(P===window)return;let applied=null,raf=0;`,
		`const tell=(t)=>P.postMessage({artifactsCompare:t,x:scrollX,y:scrollY},O);`,
		`addEventListener("scroll",()=>{if(!raf)raf=requestAnimationFrame(()=>{raf=0;const a=applied;applied=null;`,
		`if(!a||a.x!==scrollX||a.y!==scrollY)tell("scroll")})},{passive:true});`,
		`addEventListener("message",(e)=>{const d=e.data;`,
		`if(e.source!==P||e.origin!==O||!d||d.artifactsCompare!=="scrollTo")return;`,
		`const x=scrollX,y=scrollY;scrollTo({left:+d.x||0,top:+d.y||0,behavior:"instant"});`,
		`if(scrollX!==x||scrollY!==y)applied={x:scrollX,y:scrollY};tell("at")});`,
		`addEventListener("pagehide",()=>tell("leave"));`,
		`tell("ready")`,
	].join("");
	return `<script>(()=>{${js}})();</script>`;
}
