import { type ArtifactRow, previewUrl } from "./artifacts.ts";
import type { ArtifactKind } from "./mime.ts";

/**
 * Gallery thumbnails: a static screenshot of each artifact, so the dashboard shows pictures instead of running
 * up to 50 untrusted pages at once.
 *
 * Browser Rendering opens the artifact through a short-lived signed preview URL and returns a WebP. It is
 * captured in the background when a version is published (waitUntil), lazily when the gallery lists an artifact
 * without one, and by the hourly cron, which also backfills artifacts that predate this feature.
 *
 * Storage: one object per artifact at a/<id>/thumb/<version>-<capture>.webp (thumb_key), showing the current version.
 * Each capture writes its own key, so a late or superseded capture can only ever remove its own object. Keeping it under
 * the artifact's prefix means every delete path that removes a/<id>/ (trash purge, "Delete forever", user
 * deletion, a failed publish) removes it too. Blobs are a/<id>/<sha256> and are only ever deleted by their own
 * hash, so the thumb/ folder never collides with them; anything that sweeps a/<id>/ for unreferenced blobs must
 * skip thumb/. Only the current version has a picture, so deleting old versions never strands one.
 *
 * Thumbnails don't count toward the storage limit: they are small, made by the service rather than uploaded,
 * and written in the background, where a quota failure would have nobody to report to.
 */

/** Kinds whose card needs a screenshot. Images show their own file; video, audio and other files keep their own card. */
export const CAPTURED_KINDS: readonly ArtifactKind[] = ["html", "markdown", "code", "text", "data", "pdf"];

/** Page size the artifact is laid out at, and the scale it is captured at (640x400 pixels: 2x a gallery card). */
const VIEWPORT = { width: 1280, height: 800, deviceScaleFactor: 0.5 };
const MAX_BYTES = 2 * 1024 * 1024;
/** Attempts per version before the card settles on its icon. */
export const MAX_FAILURES = 3;
const RETRY_AFTER_MS = 60 * 60 * 1000;
/** How long one capture may hold an artifact before another may try (a capture takes seconds). */
const LEASE_MS = 3 * 60 * 1000;
/** A capture gives up after this, well inside its lease, so it never writes once another capture may own the artifact. */
const CAPTURE_TIMEOUT_MS = 90 * 1000;
/**
 * Work started with waitUntil only gets about 30 s after the response, so captures started by a request share
 * this budget. One that runs out is put back for the cron, which has minutes, without counting as a failure.
 */
const REQUEST_BUDGET_MS = 25_000;
/** Time kept back from a deadline for the D1 and R2 writes after the screenshot, and the least worth starting with. */
const CLEANUP_RESERVE_MS = 3_000;
const MIN_CAPTURE_MS = 5_000;
/** After Browser Rendering says it's busy or out of quota, leave the artifact alone this long. */
const BUSY_BACKOFF_MS = 15 * 60 * 1000;
/** The signed URL Browser Rendering opens. Short: it only has to last one page load. */
const CAPTURE_URL_TTL_MS = 5 * 60 * 1000;
const NAV_TIMEOUT_MS = 25_000;

/** Thumbnail columns on artifacts (db.ts). */
export interface ThumbColumns {
	/** Version the stored screenshot shows; null = none yet. */
	thumb_version: number | null;
	/** A capture holds the artifact until this time. */
	thumb_lease: number | null;
	thumb_failed_version: number | null;
	thumb_failures: number;
	thumb_failed_at: number | null;
	/** R2 key of the stored screenshot (thumbKey); set together with thumb_version. */
	thumb_key: string | null;
}

export function thumbnailsEnabled(env: Env): boolean {
	return env.THUMBNAILS === "on";
}

/** One key per capture (`tag` is the capture's lease), so two captures of the same version never share an object. */
export function thumbKey(artifactId: string, version: number, tag: number | string): string {
	return `a/${artifactId}/thumb/${version}-${tag}.webp`;
}

/** Thrown when Browser Rendering is out of capacity or quota: try again later, without blaming the artifact. */
export class CaptureUnavailable extends Error {}

/** Takes the screenshot. Swappable so tests can run without Browser Rendering. */
export type Capture = (env: Env, art: ArtifactRow, version: number) => Promise<Uint8Array>;

const KIND_LIST = CAPTURED_KINDS.map((k) => `'${k}'`).join(", ");

/** SQL condition (on `artifacts`) for "has no picture of its current version and may be tried now". Binds: now, now - retry. */
const WANTS_CAPTURE = `deleted_at IS NULL AND kind IN (${KIND_LIST})
	AND (thumb_version IS NULL OR thumb_version <> current_version)
	AND (thumb_lease IS NULL OR thumb_lease <= ?1)
	AND (thumb_failed_version IS NULL OR thumb_failed_version <> current_version
		OR (thumb_failures < ${MAX_FAILURES} AND thumb_failed_at <= ?2))`;

/** The same test as WANTS_CAPTURE, for a row already in hand. */
export function wantsCapture(art: ArtifactRow, now = Date.now()): boolean {
	if (art.deleted_at !== null || !CAPTURED_KINDS.includes(art.kind)) return false;
	if (art.thumb_version === art.current_version) return false;
	if (art.thumb_lease !== null && art.thumb_lease > now) return false;
	if (art.thumb_failed_version !== art.current_version) return true;
	return art.thumb_failures < MAX_FAILURES && (art.thumb_failed_at ?? 0) <= now - RETRY_AFTER_MS;
}

/**
 * The dashboard URL of an artifact's picture, or null when the card should fall back. Served from the
 * dashboard origin behind the owner's session (api.ts), so a private artifact's picture is never public.
 * While a newer version is being captured the previous picture stands in; once that capture has given up,
 * the old picture would be misleading, so there is none.
 */
export function thumbnailUrl(art: ArtifactRow): string | null {
	return shownThumbnail(art) === null ? null : `/api/artifacts/${encodeURIComponent(art.id)}/thumbnail?v=${art.thumb_version}`;
}

/** The version whose picture the artifact shows, or null. The thumbnail endpoint serves exactly this. */
export function shownThumbnail(art: ArtifactRow): number | null {
	if (art.thumb_version === null || !CAPTURED_KINDS.includes(art.kind)) return null;
	const stale = art.thumb_version !== art.current_version;
	if (stale && art.thumb_failed_version === art.current_version && art.thumb_failures >= MAX_FAILURES) return null;
	return art.thumb_version;
}

export type CaptureResult = "stored" | "skipped" | "failed";

/**
 * Captures one artifact's current version, if it still wants one and no other capture holds it. If the artifact
 * changed while the browser was busy (a new version, or new sharing), the picture is thrown away and the current
 * version captured once more: the on-publish capture of that new version found this one holding the artifact.
 * Throws CaptureUnavailable when Browser Rendering is out of capacity, so batches can stop early.
 */
export async function captureThumbnail(
	env: Env,
	artifactId: string,
	capture: Capture = browserCapture,
	now = Date.now(),
	retries = 1,
	/** When the caller's time runs out (waitUntil); captures started by the cron have none. */
	deadline = Number.POSITIVE_INFINITY,
): Promise<CaptureResult> {
	const timeLeft = () => Math.min(CAPTURE_TIMEOUT_MS, deadline - Date.now() - CLEANUP_RESERVE_MS);
	if (timeLeft() < MIN_CAPTURE_MS) return "skipped";
	// `now` decides eligibility (tests move it forward); the lease always runs from the real clock, so a capture late
	// in a long cron batch still gets its full lease. Its value also identifies this capture in the writes below.
	const lease = Math.max(now, Date.now()) + LEASE_MS;
	const art = await env.DB.prepare(
		`UPDATE artifacts SET thumb_lease = ?3 WHERE id = ?4 AND ${WANTS_CAPTURE} RETURNING *`,
	)
		.bind(now, now - RETRY_AFTER_MS, lease, artifactId)
		.first<ArtifactRow>();
	if (!art) return "skipped";
	// Measured after the claim, which can be slow itself.
	const timeoutMs = timeLeft();
	if (timeoutMs < MIN_CAPTURE_MS) {
		await release(env, art.id, lease);
		return "skipped";
	}
	const version = art.current_version;
	const key = thumbKey(art.id, version, lease);
	let bytes: Uint8Array;
	try {
		bytes = await withTimeout(capture(env, art, version), timeoutMs);
		if (!isWebp(bytes)) throw new Error("the screenshot isn't a WebP image");
		if (bytes.byteLength > MAX_BYTES) throw new Error(`the screenshot is too large (${bytes.byteLength} bytes)`);
	} catch (err) {
		if (err instanceof OutOfTime && timeoutMs < CAPTURE_TIMEOUT_MS) {
			// The request's budget ran out, not the capture's: leave it to the cron, which isn't in a hurry.
			await release(env, art.id, lease);
			return "skipped";
		}
		if (err instanceof CaptureUnavailable) {
			// Not the artifact's fault, so no failure is counted; the lease just runs longer, so gallery visits don't
			// keep asking a browser that has already said no.
			await release(env, art.id, lease, Date.now() + BUSY_BACKOFF_MS);
			throw err;
		}
		console.warn(`Thumbnail for artifact ${art.id} v${version} failed:`, err instanceof Error ? err.message : err);
		await env.DB.prepare(
			`UPDATE artifacts SET thumb_lease = NULL,
			   thumb_failures = CASE WHEN thumb_failed_version = ?1 THEN thumb_failures + 1 ELSE 1 END,
			   thumb_failed_version = ?1, thumb_failed_at = ?2
			 WHERE id = ?3 AND thumb_lease = ?4`,
		)
			.bind(version, Date.now(), art.id, lease)
			.run();
		return "failed";
	}
	try {
		await env.FILES.put(key, bytes, { httpMetadata: { contentType: "image/webp" } });
	} catch (err) {
		await release(env, art.id, lease);
		throw err;
	}
	// Only keep it if this capture still holds the artifact and the picture still shows what the owner has: no newer
	// version, and not trashed, deleted or re-shared (any of which bumps the share epoch, and the capture may have
	// photographed the "link expired" page).
	let committed: D1Result;
	try {
		committed = await env.DB.prepare(
			`UPDATE artifacts SET thumb_version = ?1, thumb_key = ?5, thumb_lease = NULL, thumb_failed_version = NULL,
			   thumb_failures = 0, thumb_failed_at = NULL
			 WHERE id = ?2 AND current_version = ?1 AND share_epoch = ?3 AND deleted_at IS NULL AND thumb_lease = ?4`,
		)
			.bind(version, art.id, art.share_epoch, lease, key)
			.run();
	} catch (err) {
		// The write may or may not have landed; keep the object only if D1 points at it.
		const row = await env.DB.prepare(`SELECT thumb_key FROM artifacts WHERE id = ?`).bind(art.id).first<{ thumb_key: string | null }>();
		if (row?.thumb_key !== key) await env.FILES.delete(key);
		await release(env, art.id, lease);
		throw err;
	}
	if (!committed.meta.changes) {
		// The key is this capture's alone, so removing it can't touch another capture's picture. It also covers an
		// artifact hard-deleted while this ran, whose prefix delete may have missed this object.
		await env.FILES.delete(key);
		await release(env, art.id, lease);
		return retries > 0
			? captureThumbnail(env, artifactId, capture, Math.max(now, Date.now()), retries - 1, deadline)
			: "skipped";
	}
	// Holding the lease, nothing else committed since the claim, so art.thumb_key is the picture this one replaces.
	if (art.thumb_key !== null && art.thumb_key !== key) await env.FILES.delete(art.thumb_key);
	return "stored";
}

/** Gives up this capture's hold on the artifact (if it still has it), or with `until`, keeps it off limits until then. */
async function release(env: Env, artifactId: string, lease: number, until: number | null = null) {
	await env.DB.prepare(`UPDATE artifacts SET thumb_lease = ? WHERE id = ? AND thumb_lease = ?`).bind(until, artifactId, lease).run();
}

class OutOfTime extends Error {}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new OutOfTime(`the capture took longer than ${Math.round(ms / 1000)} s`)), ms);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Captures in the background after a publish or new version. Errors are logged, never surfaced to the caller. */
export function scheduleThumbnail(env: Env, ctx: ExecutionContext, art: ArtifactRow, capture?: Capture): void {
	if (!thumbnailsEnabled(env) || !wantsCapture(art)) return;
	const deadline = Date.now() + REQUEST_BUDGET_MS;
	ctx.waitUntil(runQuietly(() => captureThumbnail(env, art.id, capture, Date.now(), 1, deadline)));
}

/** Gallery lists: capture a few of the listed artifacts that have no picture yet, in the background. */
export function scheduleMissing(env: Env, ctx: ExecutionContext, arts: ArtifactRow[], max = 3, capture?: Capture): void {
	if (!thumbnailsEnabled(env)) return;
	const now = Date.now();
	const ids = arts.filter((a) => wantsCapture(a, now)).slice(0, max).map((a) => a.id);
	if (!ids.length) return;
	const deadline = Date.now() + REQUEST_BUDGET_MS;
	ctx.waitUntil(
		runQuietly(async () => {
			// One at a time, sharing the request's budget: Browser Rendering limits concurrent browsers, and these are
			// a courtesy. Whatever doesn't fit is left for the next visit or the cron.
			for (const id of ids) await captureThumbnail(env, id, capture, Date.now(), 1, deadline);
		}),
	);
}

async function runQuietly(fn: () => Promise<unknown>) {
	try {
		await fn();
	} catch (err) {
		if (err instanceof CaptureUnavailable) console.warn("Thumbnail capture postponed:", err.message);
		else console.error("Thumbnail capture failed:", err);
	}
}

/**
 * The cron's share: captures up to `limit` artifacts that want a picture, newest first, which also backfills
 * artifacts published before thumbnails existed. Stops early if Browser Rendering is out of capacity.
 */
export async function backfillThumbnails(
	env: Env,
	opts: { limit?: number; now?: number; capture?: Capture } = {},
): Promise<{ stored: number; failed: number; postponed: boolean }> {
	const out = { stored: 0, failed: 0, postponed: false };
	if (!thumbnailsEnabled(env)) return out;
	const now = opts.now ?? Date.now();
	const { results } = await env.DB.prepare(`SELECT id FROM artifacts WHERE ${WANTS_CAPTURE} ORDER BY updated_at DESC LIMIT ?3`)
		.bind(now, now - RETRY_AFTER_MS, opts.limit ?? 20)
		.all<{ id: string }>();
	for (const { id } of results) {
		try {
			const res = await captureThumbnail(env, id, opts.capture, now);
			if (res === "stored") out.stored++;
			if (res === "failed") out.failed++;
		} catch (err) {
			if (!(err instanceof CaptureUnavailable)) throw err;
			out.postponed = true;
			break;
		}
	}
	return out;
}

/** "RIFF" <size> "WEBP": refuses to store an error page or JSON as a picture. */
function isWebp(bytes: Uint8Array): boolean {
	const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
	return bytes.byteLength > 12 && tag(0) === "RIFF" && tag(8) === "WEBP";
}

// ---------------------------------------------------------------------------
// Browser Rendering

/** The real capture: Browser Rendering's screenshot quick action, opening a short-lived signed preview URL. */
export const browserCapture: Capture = async (env, art, version) => {
	const url = await previewUrl(env, art, version, CAPTURE_URL_TTL_MS);
	const common = {
		viewport: VIEWPORT,
		screenshotOptions: { type: "webp" as const, quality: 70 },
		// The URL is a capability for a possibly private artifact: never let Browser Rendering cache the result.
		cacheTTL: 0,
	};
	let res: Response;
	try {
		res =
			art.kind === "pdf"
				? await env.BROWSER.quickAction("screenshot", {
						...common,
						// Served by the content origin (content.ts), not passed as `html`: on about:blank, Chrome refuses the
						// blob: worker pdf.js needs.
						url: `${url}?thumbnail=pdf`,
						gotoOptions: { timeout: NAV_TIMEOUT_MS },
						waitForSelector: { selector: "#rendered", timeout: NAV_TIMEOUT_MS },
					})
				: await env.BROWSER.quickAction("screenshot", {
						...common,
						url,
						// Pages that keep a connection open never reach networkidle0; settle for "mostly idle".
						gotoOptions: { waitUntil: "networkidle2", timeout: NAV_TIMEOUT_MS },
						bestAttempt: true,
					});
	} catch (err) {
		// No browser at all (e.g. local dev without Browser Rendering): nothing to retry soon.
		throw new Error(`Browser Rendering is unavailable: ${err instanceof Error ? err.message : err}`);
	}
	if (res.status === 429 || res.status === 503) throw new CaptureUnavailable(`Browser Rendering returned ${res.status}`);
	if (!res.ok) throw new Error(`Browser Rendering returned ${res.status}: ${(await res.text()).slice(0, 200)}`);
	return new Uint8Array(await res.arrayBuffer());
};

/**
 * Headless Chrome shows a PDF as a download, not a page, so PDFs are drawn with pdf.js: page 1, full width.
 * The content origin serves this page for a PDF entry opened with ?thumbnail=pdf, so it runs on the artifact's
 * own origin with its own signed URL, like the artifact itself. pdf.js comes from jsDelivr pinned by hash.
 * fetch() checks the integrity, so a tampered copy never runs next to the signed URL; the verified code then loads
 * from blob: URLs.
 */
const PDFJS = {
	lib: {
		url: "https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/build/pdf.min.mjs",
		integrity: "sha384-6MTG6VynDVMfHzijur0VKc9BdrA6HaXHZd+pK6iGWh2acDj3CibR0CRwHizMoy1N",
	},
	worker: {
		url: "https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/build/pdf.worker.min.mjs",
		integrity: "sha384-/+r9qqXFj/8aZJ0d2yiuf6sqAR9T1UyN6NdZoI8cMvzccicdUNx62wDS8JsPedce",
	},
};

export function pdfPage(pdfUrl: string): string {
	// JSON inside a <script>: escape "<" so no value can close the element.
	const data = JSON.stringify({ pdf: pdfUrl, ...PDFJS }).replace(/</g, "\\u003c");
	return `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;background:#fff}canvas{display:block;width:100%}</style>
<body><script type="module">
const cfg = ${data};
async function verified(file) {
	const res = await fetch(file.url, { integrity: file.integrity });
	if (!res.ok) throw new Error("pdf.js didn't load");
	return URL.createObjectURL(new Blob([await res.text()], { type: "text/javascript" }));
}
const pdfjs = await import(await verified(cfg.lib));
pdfjs.GlobalWorkerOptions.workerPort = new Worker(await verified(cfg.worker), { type: "module" });
const doc = await pdfjs.getDocument({ url: cfg.pdf, isEvalSupported: false, disableRange: true, disableStream: true }).promise;
const page = await doc.getPage(1);
const viewport = page.getViewport({ scale: (${VIEWPORT.width} * ${VIEWPORT.deviceScaleFactor}) / page.getViewport({ scale: 1 }).width });
const canvas = document.createElement("canvas");
canvas.width = Math.ceil(viewport.width);
canvas.height = Math.ceil(viewport.height);
document.body.append(canvas);
await page.render({ canvas, viewport }).promise;
const done = document.createElement("i");
done.id = "rendered";
document.body.append(done);
</script>`;
}
