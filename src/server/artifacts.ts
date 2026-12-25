import { hashPassword, randomId, sha256Hex, signToken } from "./crypto.ts";
import { RECOMPUTE_STORED_BYTES } from "./db.ts";
import {
	type ArtifactKind,
	contentTypeFor,
	defaultEntry,
	isTextType,
	kindFor,
	normalizePath as normalizePathUnsafe,
} from "./mime.ts";
import { cleanTags, parseTags, pruneTags, TAGS_COLUMN, tagFilter, tagLimitError, tagStatements } from "./tags.ts";
import { resetPasswordAttempts } from "./throttle.ts";
import type { ThumbColumns } from "./thumbnails.ts";

export const LIMITS = {
	maxFileBytes: 50 * 1024 * 1024,
	/**
	 * Largest text file edit_artifact_file will open. An edit holds the decoded string (up to 2 bytes per character),
	 * a fresh copy per replacement, and the re-encoded bytes being hashed and stored, all at once. A 50 MB file would
	 * pass the Worker's 128 MB memory limit; 5 MB keeps the worst case under half of it. Bigger files can still be
	 * replaced whole with update_artifact. Checked against the stored size, before the body is read.
	 */
	maxEditBytes: 5 * 1024 * 1024,
	maxArtifactBytes: 200 * 1024 * 1024,
	maxFiles: 2000,
	maxTitle: 200,
	maxDescription: 2000,
	minPassword: 8,
	maxPassword: 200,
};

export type Visibility = "private" | "link" | "password";

export interface ArtifactRow extends ThumbColumns {
	id: string;
	user_id: string;
	slug: string;
	title: string;
	description: string;
	kind: ArtifactKind;
	entry: string;
	visibility: Visibility;
	password_hash: string | null;
	share_epoch: number;
	expires_at: number | null;
	current_version: number;
	size_bytes: number;
	/** Bytes this artifact holds in storage: each distinct file once, across all of its versions. */
	stored_bytes: number;
	file_count: number;
	source: string;
	model: string;
	created_at: number;
	updated_at: number;
	/** Set while the artifact is in trash; null otherwise. */
	deleted_at: number | null;
	/** 1 = temporary: the hourly cron moves it to trash once expires_at passes. Only meaningful with an expiry. */
	delete_on_expiry: number;
	/** Tag names as a JSON array; only on rows read with TAGS_COLUMN (tags.ts). */
	tags_json?: string | null;
}

/** Days a temporary artifact lives when no expiry is given, and the longest expiry a publish can ask for. */
export const TEMPORARY_DEFAULT_DAYS = 7;
export const MAX_EXPIRY_DAYS = 365;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface FileRow {
	artifact_id: string;
	version: number;
	path: string;
	content_type: string;
	size: number;
	sha256: string;
}

export interface VersionRow {
	artifact_id: string;
	version: number;
	entry: string;
	kind: ArtifactKind;
	message: string;
	source: string;
	model: string;
	size_bytes: number;
	file_count: number;
	created_at: number;
}

export interface FileInput {
	path: string;
	/** UTF-8 text, or base64 when encoding is "base64". */
	content?: string;
	encoding?: "utf8" | "base64";
	/** Fetch the bytes from this http(s) URL instead of sending them inline. */
	url?: string;
	/** Raw bytes, e.g. from a multipart upload. */
	bytes?: Uint8Array<ArrayBuffer>;
	content_type?: string;
}

export class ArtifactError extends Error {
	constructor(
		message: string,
		public status: 400 | 403 | 404 | 409 | 413 = 400,
	) {
		super(message);
	}
}

/** Path validation errors are the caller's fault, so surface them as 400s. */
function normalizePath(input: string): string {
	try {
		return normalizePathUnsafe(input);
	} catch (err) {
		throw new ArtifactError(err instanceof Error ? err.message : String(err));
	}
}

export function blobKey(artifactId: string, sha256: string) {
	return `a/${artifactId}/${sha256}`;
}

// ---------------------------------------------------------------------------
// Reading

/** A live (not trashed) artifact of this user; trashed ones are "not found" to every read, edit and sharing path. */
export async function getOwnedArtifact(env: Env, userId: string, id: string): Promise<ArtifactRow> {
	const row = await env.DB.prepare(`SELECT *, ${TAGS_COLUMN} FROM artifacts WHERE id = ? AND user_id = ? AND deleted_at IS NULL`)
		.bind(id, userId)
		.first<ArtifactRow>();
	if (!row) throw new ArtifactError(`Artifact ${id} not found`, 404);
	return row;
}

export async function listFiles(env: Env, artifactId: string, version: number): Promise<FileRow[]> {
	const { results } = await env.DB.prepare(
		`SELECT * FROM artifact_files WHERE artifact_id = ? AND version = ? ORDER BY path`,
	)
		.bind(artifactId, version)
		.all<FileRow>();
	return results;
}

export async function listVersions(env: Env, artifactId: string): Promise<VersionRow[]> {
	const { results } = await env.DB.prepare(
		`SELECT * FROM artifact_versions WHERE artifact_id = ? ORDER BY version DESC`,
	)
		.bind(artifactId)
		.all<VersionRow>();
	return results;
}

export interface ListQuery {
	q?: string;
	kind?: string;
	visibility?: string;
	/** Only artifacts with this tag (any case). */
	tag?: string;
	sort?: "updated" | "created" | "title" | "size";
	limit?: number;
	offset?: number;
}

export async function listArtifacts(env: Env, userId: string, query: ListQuery) {
	const where = ["user_id = ?", "deleted_at IS NULL"];
	const params: unknown[] = [userId];
	if (query.q?.trim()) {
		where.push(`(title LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\' OR entry LIKE ? ESCAPE '\\')`);
		const like = `%${query.q.trim().replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
		params.push(like, like, like);
	}
	if (query.kind) {
		where.push("kind = ?");
		params.push(query.kind);
	}
	if (query.visibility) {
		where.push("visibility = ?");
		params.push(query.visibility);
	}
	const tag = tagFilter(query.tag);
	if (tag !== undefined) {
		where.push(
			"id IN (SELECT x.artifact_id FROM artifact_tags x JOIN tags t ON t.id = x.tag_id WHERE t.user_id = ? AND t.name = ? COLLATE NOCASE)",
		);
		params.push(userId, tag);
	}
	const order = {
		updated: "updated_at DESC",
		created: "created_at DESC",
		title: "title COLLATE NOCASE ASC",
		size: "size_bytes DESC",
	}[query.sort ?? "updated"];
	const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
	const offset = Math.max(query.offset ?? 0, 0);
	const sqlWhere = where.join(" AND ");
	const [rows, total] = await Promise.all([
		env.DB.prepare(`SELECT *, ${TAGS_COLUMN} FROM artifacts WHERE ${sqlWhere} ORDER BY ${order} LIMIT ? OFFSET ?`)
			.bind(...params, limit, offset)
			.all<ArtifactRow>(),
		env.DB.prepare(`SELECT COUNT(*) AS n FROM artifacts WHERE ${sqlWhere}`)
			.bind(...params)
			.first<{ n: number }>(),
	]);
	return { items: rows.results, total: total?.n ?? 0, limit, offset };
}

// ---------------------------------------------------------------------------
// Writing

interface StoredFile {
	path: string;
	content_type: string;
	size: number;
	sha256: string;
}

const MAX_REDIRECTS = 5;
const PRIVATE_SUFFIXES = [".local", ".localhost", ".internal", ".lan", ".home.arpa"];

/**
 * Checks a URL the server is asked to fetch a file from (`files[].url`). Only public-looking http(s) hosts on
 * the default port pass: no IP addresses, single-label or private names, credentials, or this service's own hosts.
 * Redirects are followed by hand so every hop gets the same check.
 */
export function assertFetchableUrl(env: Env, raw: string, label: string): URL {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new ArtifactError(`${label}: invalid url`);
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") {
		throw new ArtifactError(`${label}: only http(s) URLs can be fetched`);
	}
	const host = url.hostname.toLowerCase().replace(/[.]$/, "");
	const own = [env.APP_ORIGIN, env.CONTENT_ORIGIN, env.OIDC_ISSUER].map((origin) => new URL(origin).hostname);
	const refused =
		url.username !== "" ||
		url.password !== "" ||
		url.port !== "" ||
		!host.includes(".") ||
		// IP literals. URL parsing has already turned decimal, hex and octal IPv4 forms into dotted quads.
		host.startsWith("[") ||
		/^[0-9.]+$/.test(host) ||
		PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix)) ||
		own.includes(host);
	if (refused) {
		throw new ArtifactError(`${label}: that URL can't be fetched. Use a public http(s) address on the default port.`);
	}
	return url;
}

async function fetchBytes(env: Env, input: FileInput & { url: string }): Promise<Uint8Array<ArrayBuffer>> {
	let url = assertFetchableUrl(env, input.url, input.path);
	let res: Response;
	for (let hop = 0; ; hop++) {
		try {
			res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(30_000) });
		} catch {
			throw new ArtifactError(`${input.path}: couldn't fetch from ${url.host}`);
		}
		if (res.status < 300 || res.status >= 400) break;
		const location = res.headers.get("location");
		if (!location || hop >= MAX_REDIRECTS) throw new ArtifactError(`${input.path}: ${url.host} redirected too many times`);
		url = assertFetchableUrl(env, new URL(location, url).href, input.path);
	}
	if (!res.ok || !res.body) throw new ArtifactError(`${input.path}: fetching ${url.host} returned HTTP ${res.status}`);
	const declared = Number(res.headers.get("content-length") ?? 0);
	if (declared > LIMITS.maxFileBytes) throw new ArtifactError(`${input.path}: file exceeds ${mb(LIMITS.maxFileBytes)}`, 413);
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for await (const chunk of res.body) {
			total += chunk.byteLength;
			if (total > LIMITS.maxFileBytes) throw new ArtifactError(`${input.path}: file exceeds ${mb(LIMITS.maxFileBytes)}`, 413);
			chunks.push(chunk);
		}
	} catch (err) {
		if (err instanceof ArtifactError) throw err;
		throw new ArtifactError(`${input.path}: the download from ${url.host} was cut off`);
	}
	const out = new Uint8Array(total);
	let at = 0;
	for (const c of chunks) {
		out.set(c, at);
		at += c.byteLength;
	}
	if (!input.content_type) {
		const ct = res.headers.get("content-type");
		if (ct && contentTypeFor(input.path) === "application/octet-stream") input.content_type = ct;
	}
	return out;
}

async function loadBytes(env: Env, input: FileInput): Promise<Uint8Array<ArrayBuffer>> {
	if (input.bytes !== undefined) return input.bytes;
	if (input.url !== undefined) return fetchBytes(env, input as FileInput & { url: string });
	if (input.content === undefined) throw new ArtifactError(`${input.path}: provide content or url`);
	if (input.encoding === "base64") {
		try {
			const bin = atob(input.content.replace(/\s+/g, ""));
			return Uint8Array.from(bin, (c) => c.charCodeAt(0));
		} catch {
			throw new ArtifactError(`${input.path}: content is not valid base64`);
		}
	}
	return new TextEncoder().encode(input.content) as Uint8Array<ArrayBuffer>;
}

/** Per-account storage limit in bytes (STORAGE_LIMIT_GB); unset or 0 means no limit. */
function storageLimit(env: Env): number {
	const gb = Number(env.STORAGE_LIMIT_GB);
	return Number.isFinite(gb) && gb > 0 ? gb * 1024 ** 3 : Number.POSITIVE_INFINITY;
}

/** How much storage an account uses, as the dashboard shows it. */
export interface StorageUsage {
	/** Everything the limit counts: every artifact's stored_bytes, old versions and trash included. */
	used_bytes: number;
	/** The part held by artifacts that aren't in trash (all of their versions). */
	live_bytes: number;
	/** The part held by artifacts in trash, which is freed when they leave it. */
	trash_bytes: number;
	/** null when there is no limit. */
	limit_bytes: number | null;
}

export async function storageUsage(env: Env, userId: string): Promise<StorageUsage> {
	const row = await env.DB.prepare(
		`SELECT COALESCE(SUM(CASE WHEN deleted_at IS NULL THEN stored_bytes END), 0) AS live,
		   COALESCE(SUM(CASE WHEN deleted_at IS NOT NULL THEN stored_bytes END), 0) AS trash
		 FROM artifacts WHERE user_id = ?`,
	)
		.bind(userId)
		.first<{ live: number; trash: number }>();
	const live = row?.live ?? 0;
	const trash = row?.trash ?? 0;
	const limit = storageLimit(env);
	return {
		used_bytes: live + trash,
		live_bytes: live,
		trash_bytes: trash,
		limit_bytes: limit === Number.POSITIVE_INFINITY ? null : limit,
	};
}

/** Whose storage an upload counts against, and how many bytes that account may still add. */
interface StorageBudget {
	userId: string;
	remaining: number;
}

/** Counts every artifact's stored_bytes, old versions and trash included. */
async function storageBudget(env: Env, userId: string): Promise<StorageBudget> {
	const limit = storageLimit(env);
	if (limit === Number.POSITIVE_INFINITY) return { userId, remaining: limit };
	const row = await env.DB.prepare(`SELECT COALESCE(SUM(stored_bytes), 0) AS n FROM artifacts WHERE user_id = ?`)
		.bind(userId)
		.first<{ n: number }>();
	return { userId, remaining: Math.max(limit - (row?.n ?? 0), 0) };
}

/** sha256 of every file some version of this artifact refers to. */
async function knownBlobs(env: Env, artifactId: string): Promise<Set<string>> {
	const { results } = await env.DB.prepare(`SELECT DISTINCT sha256 FROM artifact_files WHERE artifact_id = ?`)
		.bind(artifactId)
		.all<{ sha256: string }>();
	return new Set(results.map((r) => r.sha256));
}

/**
 * "10 GB", "9.8 GB", "512 KB": base 1024, matching how STORAGE_LIMIT_GB is counted. `direction` keeps an
 * "at least" true: round a minimum to free up and a lower bound down.
 */
export function formatStorage(bytes: number, direction: "nearest" | "up" | "down" = "nearest"): string {
	const units = ["B", "KB", "MB", "GB", "TB"];
	let n = bytes;
	let i = 0;
	const to = direction === "up" ? Math.ceil : direction === "down" ? Math.floor : Math.round;
	// One decimal below 10 ("9.8 GB"), whole numbers otherwise ("120 MB", "512 B"); never "10.0".
	const round = (x: number, unit: number) => (unit === 0 || x >= 10 ? to(x) : to(x * 10) / 10);
	// Move up a unit when rounding would reach 1024 too, so it's "1 MB", never "1024 KB".
	while (i < units.length - 1 && round(n, i) >= 1024) {
		n /= 1024;
		i++;
	}
	const shown = String(round(n, i));
	return `${shown} ${units[i]}`;
}

/**
 * The error an upload gets when it doesn't fit. It reaches assistants and scripts as well as the dashboard, so it
 * says where the account stands and what frees space. It only names ways to free space that exist today and
 * doesn't claim they are the only ones.
 */
async function quotaError(env: Env, userId: string, needed: number) {
	const usage = await storageUsage(env, userId);
	const limit = usage.limit_bytes ?? 0;
	// What has to be freed, not "needs X with Y free": rounded, those two can read the same, and an account already
	// over its limit (after the limit is lowered) has to free its overage too. Whole bytes, since a fractional
	// STORAGE_LIMIT_GB gives a fractional limit and the amount must not round down to 0.
	const short = Math.ceil(usage.used_bytes + needed - limit);
	const fit =
		short > 0
			? `this change adds at least ${formatStorage(needed, "down")}, so free at least ${formatStorage(short, "up")} before trying again. `
			: // The usage read happens after the limit check, so space may have been freed in between.
				"this change didn't fit when it was checked, but space has been freed since, so try again. ";
	const trash =
		usage.trash_bytes > 0
			? `${formatStorage(usage.trash_bytes)} of that is in the trash: emptying it at ${env.APP_ORIGIN}/trash frees that space. `
			: "";
	return new ArtifactError(
		`Storage limit reached: this account uses ${formatStorage(usage.used_bytes)} of its ${formatStorage(limit)}, ` +
			`counting old versions and trash, and ${fit}${trash}Deleted artifacts keep counting until they are deleted for ` +
			"good, so to make more room, delete old versions (on an artifact's Versions tab) or artifacts you no longer " +
			"need, and then empty the trash.",
		413,
	);
}

const WRITE_LOCK_MS = 15 * 60 * 1000;

/**
 * Before blobs are deleted, the lock must have at least this long left. Checking and deleting aren't atomic, so a
 * lock that expires in between could let another request decide to reuse a blob that is about to go.
 */
const BLOB_DELETE_MARGIN_MS = 60 * 1000;

/** Held while one request changes an artifact's files. */
interface WriteLock {
	/**
	 * Whether this request still holds the lock, with at least `marginMs` to spare. It expires if the request
	 * outlives WRITE_LOCK_MS, and another request may then take it.
	 */
	held(marginMs?: number): Promise<boolean>;
	/**
	 * Statements to wrap a D1 batch in: the first fails the whole batch (write_lock_lost) unless this request still
	 * holds the lock when the batch runs; the second clears the guard row again.
	 */
	fence(): [D1PreparedStatement, D1PreparedStatement];
}

/** A batch fenced with WriteLock.fence() failed because the lock had expired and might belong to someone else. */
function lockLost(err: unknown) {
	return String(err).includes("write_lock_lost");
}

const LOCK_LOST_MESSAGE = "This change took too long and another change to the artifact started; try again";

/**
 * Runs `fn` as the only file-changing update of this artifact; a second one gets a 409 straight away.
 *
 * An upload writes its blobs before its version is committed and removes them again if that fails. Blob keys
 * are the content's hash, so two uploads of the same new bytes share a key: without the lock, one that fails
 * could delete the blob the other is about to commit. Deleting old versions has the same problem from the other
 * side: a blob it removes may be one a concurrent upload or restore skipped writing because a version already had
 * it. So every path that commits a version from existing blobs, or removes blobs, runs under this lock. The lock
 * is a row with an expiry, so a request that dies frees it. Because it can expire under a slow request, the D1
 * transactions that commit a version or delete versions re-check it inside the transaction (`fence`), and blob
 * deletes re-check it first (`held`). Check ownership before calling: otherwise anyone could hold up someone
 * else's artifact.
 */
async function withWriteLock<T>(env: Env, artifactId: string, fn: (lock: WriteLock) => Promise<T>): Promise<T> {
	const holder = randomId(16);
	const now = Date.now();
	const row = await env.DB.prepare(
		`INSERT INTO artifact_write_locks (artifact_id, holder, expires_at) VALUES (?1, ?2, ?3)
		 ON CONFLICT (artifact_id) DO UPDATE SET holder = ?2, expires_at = ?3 WHERE expires_at <= ?4
		 RETURNING holder`,
	)
		.bind(artifactId, holder, now + WRITE_LOCK_MS, now)
		.first<{ holder: string }>();
	if (row?.holder !== holder) {
		throw new ArtifactError("Another change to this artifact is in progress; try again in a moment", 409);
	}
	const lock: WriteLock = {
		held: async (marginMs = 0) =>
			!!(await env.DB.prepare(`SELECT 1 FROM artifact_write_locks WHERE artifact_id = ? AND holder = ? AND expires_at > ?`)
				.bind(artifactId, holder, Date.now() + marginMs)
				.first()),
		fence: () => [
			env.DB.prepare(
				`INSERT INTO write_lock_guard (held)
				 SELECT EXISTS (SELECT 1 FROM artifact_write_locks WHERE artifact_id = ? AND holder = ? AND expires_at > ?)`,
			).bind(artifactId, holder, Date.now()),
			env.DB.prepare(`DELETE FROM write_lock_guard`),
		],
	};
	try {
		return await fn(lock);
	} finally {
		await env.DB.prepare(`DELETE FROM artifact_write_locks WHERE artifact_id = ? AND holder = ?`)
			.bind(artifactId, holder)
			.run()
			.catch((err) => console.error(`Releasing the write lock on artifact ${artifactId} failed:`, err));
	}
}

/**
 * Deletes blobs no version needs: ones written for a version that was never committed, or ones only deleted
 * versions used. Any blob a version still refers to is skipped. Needs the artifact's write lock: while it is held,
 * no other request can be between choosing to reuse or write a blob and committing a version that uses it. If the
 * lock has been lost, the blobs are left where they are rather than risk deleting one in use; an unused blob
 * wastes space but breaks nothing.
 */
async function discardBlobs(env: Env, artifactId: string, shas: string[], lock: WriteLock) {
	if (!shas.length) return;
	try {
		if (!(await lock.held(BLOB_DELETE_MARGIN_MS))) {
			console.warn(`The write lock on artifact ${artifactId} is lost or nearly expired; leaving ${shas.length} unused file(s) in storage`);
			return;
		}
		const referenced = await knownBlobs(env, artifactId);
		const keys = shas.filter((sha) => !referenced.has(sha)).map((sha) => blobKey(artifactId, sha));
		for (let i = 0; i < keys.length; i += 1000) await env.FILES.delete(keys.slice(i, i + 1000));
	} catch (err) {
		console.error(`Cleaning up unused files of artifact ${artifactId} failed:`, err);
	}
}

/** Workers allow 6 connections waiting for a response at once; this leaves room for the database. */
const MAX_PARALLEL_WRITES = 4;

/** Decoded copies of inline files that running writes may hold together, well inside the Worker's 128 MB. */
const MAX_HELD_BYTES = 16 * 1024 * 1024;

/** Runs a few writes at once. A failed write never rejects on its own: `room` and `drain` throw its error. */
class ParallelWrites {
	private running = new Set<Promise<void>>();
	private heldBytes = 0;
	private started = 0;
	private failure: { order: number; err: unknown } | undefined;

	/** Waits until a write holding `bytes` may start; one over the limit gets to run alone. Throws once any write has failed. */
	async room(bytes: number) {
		while (
			!this.failure &&
			this.running.size > 0 &&
			(this.running.size >= MAX_PARALLEL_WRITES || this.heldBytes + bytes > MAX_HELD_BYTES)
		) {
			await Promise.race(this.running);
		}
		if (this.failure) throw this.failure.err;
	}

	/** Starts a write without waiting for it. Call `room` first. */
	start(bytes: number, write: () => Promise<unknown>) {
		const order = this.started++;
		this.heldBytes += bytes;
		const run: Promise<void> = Promise.resolve()
			.then(write)
			.catch((err: unknown) => {
				if (!this.failure || order < this.failure.order) this.failure = { order, err };
			})
			.then(() => {
				this.heldBytes -= bytes;
				this.running.delete(run);
			});
		this.running.add(run);
	}

	/** Waits for every running write to settle, then throws the error of the earliest-started one that failed, if any. */
	async drain() {
		await Promise.all(this.running);
		if (this.failure) throw this.failure.err;
	}
}

/**
 * Writes the given files to R2, a few at a time; everything else happens in input order. Blobs the artifact
 * already has (`known`) are not written again and cost no quota. Every blob it does write is added to `created`
 * as it goes, so the caller can remove them if the version is not committed, including when this throws
 * part-way. No write is still running by the time this returns or throws.
 */
async function storeFiles(
	env: Env,
	artifactId: string,
	inputs: FileInput[],
	known: Set<string>,
	budget: StorageBudget,
	created: string[] = [],
): Promise<{ files: StoredFile[]; newBytes: number }> {
	const seen = new Set<string>();
	const files: StoredFile[] = [];
	let newBytes = 0;
	const writes = new ParallelWrites();
	try {
		for (const input of inputs) {
			const path = normalizePath(input.path);
			if (seen.has(path)) throw new ArtifactError(`Duplicate path "${path}"`);
			seen.add(path);
			const loaded = { ...input, path };
			// Uploaded bytes are in memory already, so writing them holds nothing extra. Inline content is decoded into a
			// copy: make room for about that much before loading it. A URL's size isn't known up front, so it goes alone.
			const uploaded = input.bytes !== undefined;
			const fetched = !uploaded && input.url !== undefined;
			if (fetched) await writes.drain();
			else await writes.room(uploaded ? 0 : (input.content?.length ?? 0));
			const bytes = await loadBytes(env, loaded);
			if (bytes.byteLength > LIMITS.maxFileBytes) throw new ArtifactError(`${path}: file exceeds ${mb(LIMITS.maxFileBytes)}`, 413);
			const sha256 = await sha256Hex(bytes);
			const content_type = loaded.content_type?.trim() || contentTypeFor(path);
			if (!known.has(sha256)) {
				// An early answer; the limit is enforced for real when the version is committed (writeVersion).
				if (newBytes + bytes.byteLength > budget.remaining) throw await quotaError(env, budget.userId, newBytes + bytes.byteLength);
				const held = uploaded ? 0 : bytes.byteLength;
				await writes.room(held);
				// Recorded before the write starts, so an identical file later in this upload isn't written or counted again.
				known.add(sha256);
				created.push(sha256);
				newBytes += bytes.byteLength;
				writes.start(held, () => env.FILES.put(blobKey(artifactId, sha256), bytes, { httpMetadata: { contentType: content_type } }));
				if (fetched) await writes.drain();
			}
			files.push({ path, content_type, size: bytes.byteLength, sha256 });
		}
	} finally {
		// Callers clean up as soon as this throws, so nothing may still be writing. A failed write belongs to an earlier
		// file than any error thrown above, so its error replaces that one.
		await writes.drain();
	}
	return { files, newBytes };
}

/** The password for a protected link: required, and long enough that guessing through the rate limit is hopeless. */
function checkPassword(password: string | undefined): string {
	if (!password) throw new ArtifactError("A password is required for password visibility");
	if (password.length < LIMITS.minPassword) throw new ArtifactError(`Password must be at least ${LIMITS.minPassword} characters`);
	if (password.length > LIMITS.maxPassword) throw new ArtifactError("Password is too long");
	return password;
}

/** A password only goes with password visibility. */
function checkPasswordUsed(password: string | undefined, visibility: Visibility) {
	if (password && visibility !== "password") {
		throw new ArtifactError('A password only works with visibility "password". Set that, or leave the password out');
	}
}

function checkTotals(files: StoredFile[]) {
	if (files.length === 0) throw new ArtifactError("An artifact needs at least one file");
	if (files.length > LIMITS.maxFiles) throw new ArtifactError(`Too many files (max ${LIMITS.maxFiles})`, 413);
	const size = files.reduce((n, f) => n + f.size, 0);
	if (size > LIMITS.maxArtifactBytes) throw new ArtifactError(`Artifact exceeds ${mb(LIMITS.maxArtifactBytes)}`, 413);
	return size;
}

function resolveEntry(files: StoredFile[], requested?: string, previous?: string): StoredFile {
	const byPath = new Map(files.map((f) => [f.path, f]));
	if (requested) {
		const p = normalizePath(requested);
		const hit = byPath.get(p);
		if (!hit) throw new ArtifactError(`Entry "${p}" is not one of the artifact's files`);
		return hit;
	}
	if (previous && byPath.has(previous)) return byPath.get(previous)!;
	return byPath.get(defaultEntry([...byPath.keys()]))!;
}

function cleanTitle(title: string | undefined, fallback: string) {
	const t = (title ?? "").trim().slice(0, LIMITS.maxTitle);
	return t || fallback;
}

/** Commits a version and returns the artifact's row as that same transaction left it. */
async function writeVersion(
	env: Env,
	artifactId: string,
	version: number,
	files: StoredFile[],
	meta: { entry: string; kind: ArtifactKind; message: string; source: string; model: string; size: number; now: number },
	around: { before?: D1PreparedStatement[]; after?: D1PreparedStatement[] },
	/** Whose storage this version counts against, and how many bytes it adds. */
	quota: { userId: string; newBytes: number },
	/** The artifact's write lock, for any version but the first of a new artifact (whose id nobody else knows yet). */
	lock?: WriteLock,
): Promise<ArtifactRow> {
	const limit = storageLimit(env);
	const metered = quota.newBytes > 0 && limit !== Number.POSITIVE_INFINITY;
	const [fence, unfence] = lock?.fence() ?? [];
	// D1 runs a batch as one transaction, so the version is all-or-nothing.
	const statements = [
		// The files this version reuses rather than writes were chosen while holding the lock. If it has expired since,
		// a delete may have removed some of them, so the version must not commit.
		...(fence ? [fence] : []),
		// The storage limit is checked here, inside the transaction, so parallel uploads can't each pass on a stale
		// reading of the account's usage. storage_guard's CHECK fails the whole batch if this version doesn't fit.
		...(metered
			? [
					env.DB.prepare(
						`INSERT INTO storage_guard (within_limit)
						 SELECT (SELECT COALESCE(SUM(stored_bytes), 0) FROM artifacts WHERE user_id = ?) + ? <= ?`,
					).bind(quota.userId, quota.newBytes, limit),
				]
			: []),
		...(around.before ?? []),
		env.DB.prepare(
			`INSERT INTO artifact_versions (artifact_id, version, entry, kind, message, source, model, size_bytes, file_count, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).bind(artifactId, version, meta.entry, meta.kind, meta.message, meta.source, meta.model, meta.size, files.length, meta.now),
		...files.map((f) =>
			env.DB.prepare(
				`INSERT INTO artifact_files (artifact_id, version, path, content_type, size, sha256) VALUES (?, ?, ?, ?, ?, ?)`,
			).bind(artifactId, version, f.path, f.content_type, f.size, f.sha256),
		),
		...(around.after ?? []),
	];
	// Read back in the same trip, once every write that changes the row or its tags is done.
	const rowAt = statements.length;
	statements.push(
		env.DB.prepare(`SELECT *, ${TAGS_COLUMN} FROM artifacts WHERE id = ?`).bind(artifactId),
		...(metered ? [env.DB.prepare(`DELETE FROM storage_guard`)] : []),
		...(unfence ? [unfence] : []),
	);
	try {
		const results = await env.DB.batch<ArtifactRow>(statements);
		return results[rowAt]!.results[0]!;
	} catch (err) {
		if (lockLost(err)) throw new ArtifactError(LOCK_LOST_MESSAGE, 409);
		const tagErr = tagLimitError(err);
		if (tagErr) throw tagErr;
		if (String(err).includes("CHECK constraint failed")) throw await quotaError(env, quota.userId, quota.newBytes);
		if (String(err).includes("UNIQUE") || String(err).includes("PRIMARY KEY")) {
			throw new ArtifactError("The artifact was changed concurrently; fetch it again and retry", 409);
		}
		throw err;
	}
}

export interface CreateInput {
	title?: string;
	description?: string;
	files: FileInput[];
	entry?: string;
	visibility?: Visibility;
	password?: string;
	message?: string;
	source?: string;
	model?: string;
	/** The share link stops working after this many days. */
	expires_in_days?: number;
	/** Move the artifact to trash when it expires. Defaults the expiry to 7 days and visibility to "link". */
	temporary?: boolean;
	/** Tag names; existing tags are reused, matching case-insensitively. */
	tags?: string[];
}

function expiryFromDays(days: number | undefined, temporary: boolean | undefined, now: number): number | null {
	if (days === undefined) return temporary ? now + TEMPORARY_DEFAULT_DAYS * DAY_MS : null;
	if (!Number.isFinite(days) || days <= 0 || days > MAX_EXPIRY_DAYS) {
		throw new ArtifactError(`expires_in_days must be more than 0 and at most ${MAX_EXPIRY_DAYS}`);
	}
	return now + Math.round(days * DAY_MS);
}

export async function createArtifact(env: Env, userId: string, input: CreateInput): Promise<ArtifactRow> {
	// Validate the cheap options before storing any bytes.
	const expiresAt = expiryFromDays(input.expires_in_days, input.temporary, Date.now());
	const visibility = input.visibility ?? (input.temporary ? "link" : "private");
	checkPasswordUsed(input.password, visibility);
	const id = randomId(12);
	const password = visibility === "password" ? checkPassword(input.password) : null;
	const tags = input.tags === undefined ? [] : cleanTags(input.tags);
	const budget = await storageBudget(env, userId);
	try {
		const { files, newBytes } = await storeFiles(env, id, input.files, new Set(), budget);
		const size = checkTotals(files);
		const entry = resolveEntry(files, input.entry);
		const kind = kindFor(entry.path, entry.content_type);
		const passwordHash = password === null ? null : await hashPassword(password);
		const now = Date.now();
		const source = (input.source ?? "").slice(0, 100);
		const model = (input.model ?? "").slice(0, 100);
		const title = cleanTitle(input.title, entry.path);
		const description = (input.description ?? "").slice(0, LIMITS.maxDescription);

		const insert = env.DB.prepare(
			`INSERT INTO artifacts (id, user_id, slug, title, description, kind, entry, visibility, password_hash, current_version,
			   size_bytes, stored_bytes, file_count, source, model, created_at, updated_at, expires_at, delete_on_expiry)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).bind(
			id,
			userId,
			randomId(12),
			title,
			description,
			kind,
			entry.path,
			visibility,
			passwordHash,
			size,
			newBytes,
			files.length,
			source,
			model,
			now,
			now,
			expiresAt,
			input.temporary ? 1 : 0,
		);
		// The artifact row goes first in the same transaction so the versions' foreign keys resolve.
		return await writeVersion(
			env,
			id,
			1,
			files,
			{ entry: entry.path, kind, message: input.message ?? "Created", source, model, size, now },
			{ before: [insert], after: tags.length ? tagStatements(env.DB, userId, [id], { set: tags }, { includeTrash: true }) : [] },
			{ userId, newBytes },
		);
	} catch (err) {
		// Nothing was committed under this new id, so everything stored for it can go.
		await deletePrefix(env, `a/${id}/`).catch((cleanupErr) => console.error(`Cleaning up failed artifact ${id}:`, cleanupErr));
		throw err;
	}
}

export interface UpdateInput {
	files?: FileInput[];
	delete_paths?: string[];
	replace_all?: boolean;
	title?: string;
	description?: string;
	entry?: string;
	message?: string;
	source?: string;
	model?: string;
	/** Replaces the artifact's tags ([] removes them all). Tags alone don't create a version or change updated_at. */
	tags?: string[];
}

/** Creates a new version from the current one plus the given changes. */
export async function updateArtifact(env: Env, userId: string, id: string, input: UpdateInput): Promise<ArtifactRow> {
	const art = await getOwnedArtifact(env, userId, id);
	const changesFiles = (input.files?.length ?? 0) > 0 || (input.delete_paths?.length ?? 0) > 0 || input.replace_all;
	const changesEntry = input.entry !== undefined && normalizePath(input.entry) !== art.entry;
	const cleanedTags = input.tags === undefined ? undefined : cleanTags(input.tags);
	// Tag writes skip a trashed artifact exactly when the write they're batched with does, so an artifact trashed
	// mid-update gets all of the change or none of it.
	const tagWrites = (includeTrash: boolean) =>
		cleanedTags === undefined ? [] : tagStatements(env.DB, userId, [id], { set: cleanedTags }, { includeTrash });

	if (!changesFiles && !changesEntry) {
		// Metadata-only update: no new version. Retagging alone is filing, not editing, so it leaves updated_at.
		const touches = input.title !== undefined || input.description !== undefined || input.tags === undefined;
		const update = env.DB.prepare(`UPDATE artifacts SET title = ?, description = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`).bind(
			input.title !== undefined ? cleanTitle(input.title, art.title) : art.title,
			input.description !== undefined ? input.description.slice(0, LIMITS.maxDescription) : art.description,
			Date.now(),
			id,
		);
		const statements = [...(touches ? [update] : []), ...tagWrites(false)];
		try {
			await env.DB.batch(statements);
		} catch (err) {
			throw tagLimitError(err) ?? err;
		}
		return getOwnedArtifact(env, userId, id);
	}

	return withWriteLock(env, id, async (lock) => {
		// Read it again now that no other upload can commit a version underneath this one.
		const current = await getOwnedArtifact(env, userId, id);
		const created: string[] = [];
		try {
			const uploads = input.files ?? [];
			const [forUploads, existing] = await Promise.all([
				uploads.length ? Promise.all([knownBlobs(env, id), storageBudget(env, userId)]) : null,
				input.replace_all ? [] : listFiles(env, id, current.current_version),
			]);
			const stored = forUploads ? await storeFiles(env, id, uploads, ...forUploads, created) : { files: [], newBytes: 0 };
			const merged = new Map<string, StoredFile>(existing.map((f) => [f.path, f]));
			for (const p of input.delete_paths ?? []) {
				const path = normalizePath(p);
				if (!merged.delete(path) && !input.replace_all) throw new ArtifactError(`Cannot delete "${path}": no such file`);
			}
			for (const f of stored.files) merged.set(f.path, f);
			// The version commit doesn't check trash, so neither do its tag writes.
			return await commitVersion(env, current, [...merged.values()], input, lock, stored.newBytes, tagWrites(true));
		} catch (err) {
			await discardBlobs(env, id, created, lock);
			throw err;
		}
	});
}

async function commitVersion(
	env: Env,
	art: ArtifactRow,
	files: StoredFile[],
	input: { entry?: string; title?: string; description?: string; message?: string; source?: string; model?: string },
	/** The artifact's write lock, which the caller holds. The version only commits if it is still held. */
	lock: WriteLock,
	/** Bytes of files this version adds that the artifact did not hold before. */
	newBytes = 0,
	/** More writes that commit or fail together with the version, e.g. tag changes. */
	extra: D1PreparedStatement[] = [],
): Promise<ArtifactRow> {
	const size = checkTotals(files);
	const entry = resolveEntry(files, input.entry, art.entry);
	const kind = kindFor(entry.path, entry.content_type);
	const now = Date.now();
	const version = art.current_version + 1;
	const source = (input.source ?? art.source).slice(0, 100);
	const model = (input.model ?? "").slice(0, 100) || art.model;
	const title = input.title !== undefined ? cleanTitle(input.title, art.title) : art.title;
	const description = input.description !== undefined ? input.description.slice(0, LIMITS.maxDescription) : art.description;
	return writeVersion(
		env,
		art.id,
		version,
		files,
		{ entry: entry.path, kind, message: (input.message ?? "").slice(0, 500), source, model, size, now },
		{
			after: [
				env.DB.prepare(
					`UPDATE artifacts SET current_version = ?, entry = ?, kind = ?, size_bytes = ?, stored_bytes = stored_bytes + ?,
					   file_count = ?, title = ?, description = ?, source = ?, model = ?, updated_at = ?
					 WHERE id = ? AND current_version = ?`,
				).bind(version, entry.path, kind, size, newBytes, files.length, title, description, source, model, now, art.id, art.current_version),
				...extra,
			],
		},
		{ userId: art.user_id, newBytes },
		lock,
	);
}

export interface TextEdit {
	old_str: string;
	new_str: string;
}

/** Exact find-and-replace edits on one text file, producing a new version. */
export async function editArtifactFile(
	env: Env,
	userId: string,
	id: string,
	path: string,
	edits: TextEdit[],
	meta: { message?: string; source?: string; model?: string },
): Promise<ArtifactRow> {
	await getOwnedArtifact(env, userId, id);
	const target = normalizePath(path);
	return withWriteLock(env, id, async (lock) => {
		const art = await getOwnedArtifact(env, userId, id);
		const files = await listFiles(env, id, art.current_version);
		const file = files.find((f) => f.path === target);
		if (!file) throw new ArtifactError(`No file "${target}" in artifact ${id}`, 404);
		if (!isTextType(file.content_type)) throw new ArtifactError(`"${target}" is not a text file`);
		if (file.size > LIMITS.maxEditBytes) {
			throw new ArtifactError(
				`"${target}" is over the ${mb(LIMITS.maxEditBytes)} limit for edits; upload the changed file with update_artifact instead`,
				413,
			);
		}
		const obj = await env.FILES.get(blobKey(id, file.sha256));
		if (!obj) throw new ArtifactError(`File body for "${target}" is missing`, 404);
		let text = await obj.text();
		edits.forEach((edit, i) => {
			if (!edit.old_str) throw new ArtifactError(`Edit ${i + 1}: old_str must not be empty`);
			const first = text.indexOf(edit.old_str);
			if (first === -1) throw new ArtifactError(`Edit ${i + 1}: old_str not found in ${target}`);
			if (text.indexOf(edit.old_str, first + 1) !== -1) {
				throw new ArtifactError(`Edit ${i + 1}: old_str occurs more than once in ${target}; include more context`);
			}
			text = text.slice(0, first) + edit.new_str + text.slice(first + edit.old_str.length);
		});
		const created: string[] = [];
		try {
			const [known, budget] = await Promise.all([knownBlobs(env, id), storageBudget(env, userId)]);
			const stored = await storeFiles(
				env,
				id,
				[{ path: target, content: text, content_type: file.content_type }],
				known,
				budget,
				created,
			);
			const next = files.map((f) => (f.path === target ? stored.files[0]! : f));
			const note = { message: meta.message ?? `Edited ${target}`, source: meta.source, model: meta.model };
			return await commitVersion(env, art, next, note, lock, stored.newBytes);
		} catch (err) {
			await discardBlobs(env, id, created, lock);
			throw err;
		}
	});
}

/** Copies an old version's files and entry into a new current version. Nothing is deleted. */
export async function restoreVersion(
	env: Env,
	userId: string,
	id: string,
	version: number,
	meta: { message?: string; source?: string; model?: string } = {},
): Promise<ArtifactRow> {
	await getOwnedArtifact(env, userId, id);
	// Under the lock, so the old version can't be deleted (with its blobs) between reading its files and
	// committing a new version that points at them.
	return withWriteLock(env, id, async (lock) => {
		const art = await getOwnedArtifact(env, userId, id);
		const [v, files] = await Promise.all([
			env.DB.prepare(`SELECT * FROM artifact_versions WHERE artifact_id = ? AND version = ?`)
				.bind(id, version)
				.first<VersionRow>(),
			listFiles(env, id, version),
		]);
		if (!v) throw new ArtifactError(`Version ${version} not found`, 404);
		const note = { model: meta.model, entry: v.entry, message: meta.message || `Restored version ${version}`, source: meta.source ?? "dashboard" };
		return commitVersion(env, art, files, note, lock);
	});
}

// ---------------------------------------------------------------------------
// Deleting old versions

/**
 * Either one old version, or everything but the newest `keep` versions. `expect` is the list the user confirmed (from
 * the estimate): if a new version has landed since, "keep N" now covers different versions, and the delete is refused
 * rather than removing one the user never saw in the confirmation.
 */
export type PruneTarget = { version: number } | { keep: number; expect?: number[] };

export interface PruneResult {
	/** Versions deleted (or, for an estimate, that would be), newest first. */
	versions: number[];
	/** Bytes of storage freed: files that no remaining version uses. */
	freed_bytes: number;
}

/** Which versions a prune removes. Never the current one, which is always the newest. */
async function versionsToPrune(env: Env, art: ArtifactRow, target: PruneTarget): Promise<number[]> {
	const { results } = await env.DB.prepare(`SELECT version FROM artifact_versions WHERE artifact_id = ? ORDER BY version DESC`)
		.bind(art.id)
		.all<{ version: number }>();
	const versions = results.map((r) => r.version);
	if ("version" in target) {
		if (!Number.isInteger(target.version)) throw new ArtifactError("version must be a whole number");
		if (!versions.includes(target.version)) throw new ArtifactError(`Version ${target.version} not found`, 404);
		if (target.version === art.current_version) {
			throw new ArtifactError("The current version can't be deleted. Restore another version first, then delete this one.");
		}
		return [target.version];
	}
	if (!Number.isInteger(target.keep) || target.keep < 1) throw new ArtifactError("keep must be a whole number of at least 1");
	return versions.slice(target.keep).filter((v) => v !== art.current_version);
}

/**
 * Blobs (sha256 and size) that only the given versions use, so deleting those versions frees them. A JSON list
 * keeps this one bound parameter however many versions there are.
 */
async function blobsOnlyIn(env: Env, artifactId: string, versions: number[]): Promise<{ sha256: string; size: number }[]> {
	if (!versions.length) return [];
	const { results } = await env.DB.prepare(
		`SELECT d.sha256, d.size FROM (
		   SELECT sha256, MAX(size) AS size FROM artifact_files
		   WHERE artifact_id = ?1 AND version IN (SELECT value FROM json_each(?2)) GROUP BY sha256
		 ) d
		 WHERE NOT EXISTS (
		   SELECT 1 FROM artifact_files k
		   WHERE k.artifact_id = ?1 AND k.sha256 = d.sha256 AND k.version NOT IN (SELECT value FROM json_each(?2))
		 )`,
	)
		.bind(artifactId, JSON.stringify(versions))
		.all<{ sha256: string; size: number }>();
	return results;
}

/** What `pruneVersions` would delete and free, without changing anything. A preview for the confirmation. */
export async function estimatePrune(env: Env, userId: string, id: string, target: PruneTarget): Promise<PruneResult> {
	const art = await getOwnedArtifact(env, userId, id);
	const versions = await versionsToPrune(env, art, target);
	const freed = await blobsOnlyIn(env, id, versions);
	return { versions, freed_bytes: freed.reduce((n, b) => n + b.size, 0) };
}

/**
 * Deletes old versions for good, to free storage. The current version is never deleted. Their rows go first, in
 * one transaction with the artifact's recomputed stored_bytes; then the blobs no remaining version uses. All of it
 * under the write lock, so no upload or restore can commit a version pointing at a blob this deletes. Preview
 * links to a deleted version, and restoring it, then fail with "not found".
 */
export async function pruneVersions(env: Env, userId: string, id: string, target: PruneTarget): Promise<PruneResult> {
	await getOwnedArtifact(env, userId, id);
	return withWriteLock(env, id, async (lock) => {
		const art = await getOwnedArtifact(env, userId, id);
		const versions = await versionsToPrune(env, art, target);
		if ("expect" in target && target.expect && JSON.stringify(target.expect) !== JSON.stringify(versions)) {
			throw new ArtifactError("The version history changed since you looked. Check what will be deleted and confirm again.", 409);
		}
		if (!versions.length) return { versions, freed_bytes: 0 };
		const freed = await blobsOnlyIn(env, id, versions);
		const list = JSON.stringify(versions);
		// The current_version check is a second guard: whatever the list says, the current version stays.
		const doomed = `artifact_id = ?1 AND version IN (SELECT value FROM json_each(?2))
		  AND version <> (SELECT current_version FROM artifacts WHERE id = ?1)`;
		// Fenced: if this request's lock has expired, another may already have chosen to reuse a blob this would free,
		// and recomputing stored_bytes underneath it would undercount.
		const [fence, unfence] = lock.fence();
		try {
			await env.DB.batch([
				fence,
				env.DB.prepare(`DELETE FROM artifact_files WHERE ${doomed}`).bind(id, list),
				env.DB.prepare(`DELETE FROM artifact_versions WHERE ${doomed}`).bind(id, list),
				env.DB.prepare(RECOMPUTE_STORED_BYTES).bind(id),
				unfence,
			]);
		} catch (err) {
			if (lockLost(err)) throw new ArtifactError(LOCK_LOST_MESSAGE, 409);
			throw err;
		}
		// discardBlobs checks again which blobs a version still uses, so a stale `freed` list can't delete one in use.
		await discardBlobs(
			env,
			id,
			freed.map((b) => b.sha256),
			lock,
		);
		return { versions, freed_bytes: freed.reduce((n, b) => n + b.size, 0) };
	});
}

export interface SharingInput {
	visibility?: Visibility;
	password?: string;
	expires_at?: number | null;
	regenerate_link?: boolean;
	/** Move the artifact to trash when expires_at passes. Cleared whenever the expiry is removed. */
	delete_on_expiry?: boolean;
}

/**
 * Changes only the settings present in `input`. The UPDATE works them out from the row as it is when it runs, not from
 * the copy read here to validate the request, so two changes made at the same time both apply.
 */
export async function setSharing(env: Env, userId: string, id: string, input: SharingInput): Promise<ArtifactRow> {
	const art = await getOwnedArtifact(env, userId, id);
	const visibility = input.visibility ?? art.visibility;
	checkPasswordUsed(input.password, visibility);
	let newHash: string | null = null;
	if (visibility === "password") {
		if (input.password) newHash = await hashPassword(checkPassword(input.password));
		else if (!art.password_hash) throw new ArtifactError("Set a password to use password visibility");
	}
	if (input.expires_at != null && (!Number.isFinite(input.expires_at) || input.expires_at <= Date.now())) {
		throw new ArtifactError("expires_at must be a future timestamp (ms) or null");
	}
	if (input.delete_on_expiry && (input.expires_at === undefined ? art.expires_at : input.expires_at) === null) {
		throw new ArtifactError("Set an expiry to delete the artifact when it expires");
	}
	// The settings as they will be: the ones given, and the row's own for the rest.
	const nextVisibility = "COALESCE(?2, visibility)";
	const nextExpiry = "IIF(?4, ?5, expires_at)";
	const [res] = await env.DB.batch([
		env.DB.prepare(
			// "Never expires" keeps the artifact, even one that was temporary. The last three conditions repeat the checks
			// above for a row that has changed since, so a new password is never dropped without saying so.
			`UPDATE artifacts SET
			   visibility = ${nextVisibility},
			   password_hash = CASE ${nextVisibility} WHEN 'password' THEN COALESCE(?3, password_hash) END,
			   expires_at = ${nextExpiry},
			   delete_on_expiry = IIF(${nextExpiry} IS NULL, 0, COALESCE(?6, delete_on_expiry)),
			   slug = COALESCE(?7, slug),
			   share_epoch = share_epoch + (?7 IS NOT NULL OR ?3 IS NOT NULL OR ${nextVisibility} <> visibility),
			   updated_at = ?8
			 WHERE id = ?1 AND deleted_at IS NULL
			   AND (${nextVisibility} <> 'password' OR COALESCE(?3, password_hash) IS NOT NULL)
			   AND (?3 IS NULL OR ${nextVisibility} = 'password')
			   AND (COALESCE(?6, 0) = 0 OR ${nextExpiry} IS NOT NULL)`,
		).bind(
			id,
			input.visibility ?? null,
			newHash,
			input.expires_at === undefined ? 0 : 1,
			input.expires_at ?? null,
			input.delete_on_expiry == null ? null : Number(input.delete_on_expiry),
			input.regenerate_link ? randomId(12) : null,
			Date.now(),
		),
		// A new (or removed) password starts the attempt counters and the owner's failure count from zero.
		...(newHash || (art.password_hash && visibility !== "password") ? resetPasswordAttempts(env.DB, id) : []),
	]);
	const saved = await getOwnedArtifact(env, userId, id);
	if (!res.meta.changes) throw new ArtifactError("The sharing settings just changed. Check them and try again.", 409);
	return saved;
}

/**
 * Hard-deletes an artifact: D1 rows (versions and files cascade), then its R2 prefix.
 * With `trashedBefore`, only deletes it if it is still in trash and was trashed before that time,
 * so a restore that races the purge wins. Returns whether it deleted anything.
 */
export async function deleteArtifact(env: Env, artifactId: string, trashedBefore?: number): Promise<boolean> {
	const { results } =
		trashedBefore === undefined
			? await env.DB.prepare(`DELETE FROM artifacts WHERE id = ? RETURNING user_id`).bind(artifactId).all<{ user_id: string }>()
			: await env.DB.prepare(`DELETE FROM artifacts WHERE id = ? AND deleted_at IS NOT NULL AND deleted_at < ? RETURNING user_id`)
					.bind(artifactId, trashedBefore)
					.all<{ user_id: string }>();
	if (trashedBefore !== undefined && !results.length) return false;
	// Tags only this artifact used go with it. Not worth failing the delete over: the next tag write prunes them too.
	for (const { user_id } of results) {
		await pruneTags(env.DB, user_id)
			.run()
			.catch((err) => console.error(`Pruning unused tags after deleting artifact ${artifactId} failed:`, err));
	}
	await deletePrefix(env, `a/${artifactId}/`);
	return true;
}

// ---------------------------------------------------------------------------
// Trash

export const TRASH_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Moves an artifact to trash. It also becomes private and its share epoch is bumped, so every share link,
 * password-unlocked link and preview URL stops working now and stays dead after a restore until the owner
 * shares it again. Everything else (files, versions, title, slug, dates) is kept as it was.
 */
export async function trashArtifact(env: Env, userId: string, id: string): Promise<ArtifactRow> {
	const art = await getOwnedArtifact(env, userId, id);
	const now = Date.now();
	await env.DB.prepare(
		`UPDATE artifacts SET deleted_at = ?, visibility = 'private', password_hash = NULL, share_epoch = share_epoch + 1
		 WHERE id = ? AND deleted_at IS NULL`,
	)
		.bind(now, art.id)
		.run();
	return { ...art, deleted_at: now, visibility: "private", password_hash: null, share_epoch: art.share_epoch + 1 };
}

/**
 * trashArtifact for a whole selection, in one statement, so either all of it moves or none does. Returns the ids it
 * moved, each once, in the order given; ids that are missing, someone else's or already in trash are skipped.
 */
export async function trashArtifacts(env: Env, userId: string, ids: string[]): Promise<string[]> {
	const wanted = [...new Set(ids)];
	if (!wanted.length) return [];
	// The + keeps SQLite off the user_id index, which would read every artifact the user has instead of just these.
	const { results } = await env.DB.prepare(
		`UPDATE artifacts SET deleted_at = ?, visibility = 'private', password_hash = NULL, share_epoch = share_epoch + 1
		 WHERE +user_id = ? AND deleted_at IS NULL AND id IN (SELECT value FROM json_each(?)) RETURNING id`,
	)
		.bind(Date.now(), userId, JSON.stringify(wanted))
		.all<{ id: string }>();
	const moved = new Set(results.map((r) => r.id));
	return wanted.filter((id) => moved.has(id));
}

/**
 * Moves temporary artifacts whose expiry has passed to trash, exactly as a manual delete would (private, links
 * revoked). It also clears delete_on_expiry, so restoring one from trash keeps it instead of re-trashing it an
 * hour later. Returns how many it moved.
 */
export async function trashExpired(env: Env, now = Date.now()): Promise<number> {
	const res = await env.DB.prepare(
		`UPDATE artifacts SET deleted_at = ?, visibility = 'private', password_hash = NULL, share_epoch = share_epoch + 1,
		   delete_on_expiry = 0
		 WHERE delete_on_expiry = 1 AND deleted_at IS NULL AND expires_at <= ?`,
	)
		.bind(now, now)
		.run();
	return res.meta.changes;
}

export async function restoreFromTrash(env: Env, userId: string, id: string): Promise<ArtifactRow> {
	// One trashed by hand while temporary keeps its pending expiry, unless that has already passed: a restore
	// means "keep it", so it shouldn't go straight back to trash on the next sweep.
	const res = await env.DB.prepare(
		`UPDATE artifacts SET deleted_at = NULL,
		   delete_on_expiry = CASE WHEN expires_at <= ? THEN 0 ELSE delete_on_expiry END
		 WHERE id = ? AND user_id = ? AND deleted_at IS NOT NULL`,
	)
		.bind(Date.now(), id, userId)
		.run();
	if (!res.meta.changes) throw new ArtifactError(`Artifact ${id} is not in trash`, 404);
	return getOwnedArtifact(env, userId, id);
}

/** "Delete forever" for one trashed artifact. */
export async function deleteFromTrash(env: Env, userId: string, id: string): Promise<void> {
	const row = await env.DB.prepare(`SELECT id FROM artifacts WHERE id = ? AND user_id = ? AND deleted_at IS NOT NULL`)
		.bind(id, userId)
		.first<{ id: string }>();
	if (!row || !(await deleteArtifact(env, row.id, Number.MAX_SAFE_INTEGER))) {
		throw new ArtifactError(`Artifact ${id} is not in trash`, 404);
	}
}

export async function listTrash(env: Env, userId: string, query: { limit?: number; offset?: number } = {}) {
	const limit = Math.min(Math.max(query.limit ?? 100, 1), 200);
	const offset = Math.max(query.offset ?? 0, 0);
	const [rows, total] = await Promise.all([
		env.DB.prepare(
			`SELECT *, ${TAGS_COLUMN} FROM artifacts WHERE user_id = ? AND deleted_at IS NOT NULL ORDER BY deleted_at DESC, id LIMIT ? OFFSET ?`,
		)
			.bind(userId, limit, offset)
			.all<ArtifactRow>(),
		env.DB.prepare(`SELECT COUNT(*) AS n FROM artifacts WHERE user_id = ? AND deleted_at IS NOT NULL`)
			.bind(userId)
			.first<{ n: number }>(),
	]);
	return { items: rows.results, total: total?.n ?? 0, limit, offset };
}

/**
 * Hard-deletes up to `limit` trashed artifacts: either the user's whole trash ("Empty trash"), or, without a user,
 * everything trashed more than TRASH_TTL_MS ago (the hourly purge). Bounded so one invocation stays well inside
 * the Worker's subrequest limits; callers repeat until `remaining` is 0.
 */
export async function purgeTrash(
	env: Env,
	opts: { userId?: string; now?: number; limit?: number } = {},
): Promise<{ deleted: number; remaining: number }> {
	const cutoff = opts.userId ? Number.MAX_SAFE_INTEGER : (opts.now ?? Date.now()) - TRASH_TTL_MS;
	const limit = opts.limit ?? 50;
	const scope = opts.userId ? `AND user_id = ?` : "";
	const binds = opts.userId ? [cutoff, opts.userId] : [cutoff];
	const { results } = await env.DB.prepare(
		`SELECT id FROM artifacts WHERE deleted_at IS NOT NULL AND deleted_at < ? ${scope} ORDER BY deleted_at LIMIT ?`,
	)
		.bind(...binds, limit)
		.all<{ id: string }>();
	let deleted = 0;
	for (const { id } of results) {
		try {
			if (await deleteArtifact(env, id, cutoff)) deleted++;
		} catch (err) {
			console.error(`Purging trashed artifact ${id} failed:`, err);
		}
	}
	const left = await env.DB.prepare(`SELECT COUNT(*) AS n FROM artifacts WHERE deleted_at IS NOT NULL AND deleted_at < ? ${scope}`)
		.bind(...binds)
		.first<{ n: number }>();
	return { deleted, remaining: left?.n ?? 0 };
}

export async function deletePrefix(env: Env, prefix: string) {
	let cursor: string | undefined;
	do {
		const page = await env.FILES.list({ prefix, cursor, limit: 1000 });
		if (page.objects.length) await env.FILES.delete(page.objects.map((o) => o.key));
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
}

/** Deletes a user and everything they own, trash included (D1 cascades; R2 needs explicit deletes). */
export async function deleteUserData(env: Env, userId: string) {
	// Trash everything first and revoke it, so no background thumbnail capture (thumbnails.ts) can start, or commit a
	// picture into a prefix that has already been swept.
	await env.DB.prepare(
		`UPDATE artifacts SET deleted_at = COALESCE(deleted_at, ?), share_epoch = share_epoch + 1 WHERE user_id = ?`,
	)
		.bind(Date.now(), userId)
		.run();
	const { results } = await env.DB.prepare(`SELECT id FROM artifacts WHERE user_id = ?`).bind(userId).all<{ id: string }>();
	for (const { id } of results) await deletePrefix(env, `a/${id}/`);
	await env.DB.prepare(`DELETE FROM users WHERE id = ?`).bind(userId).run();
}

// ---------------------------------------------------------------------------
// URLs

export interface ContentToken {
	/** artifact id */
	a: string;
	/** version (0 = always the current one) */
	v: number;
	/** share epoch at issue time; bumping it revokes outstanding tokens */
	s: number;
	/** expiry, ms since epoch */
	e: number;
	/** 1 when a visitor earned this link by entering the password; such links also end when the share expires */
	p?: 1;
	/**
	 * 1 for the dashboard's compare view. Pages opened with it carry a small script that reports their scroll
	 * position to the dashboard and follows the other version's (content.ts), since the dashboard can't reach
	 * into a frame on another origin to do that itself.
	 */
	c?: 1;
}

export function publicUrl(env: Env, art: Pick<ArtifactRow, "slug" | "visibility">): string | null {
	return art.visibility === "private" ? null : `${env.CONTENT_ORIGIN}/${art.slug}/`;
}

export function dashboardUrl(env: Env, art: Pick<ArtifactRow, "id">): string {
	return `${env.APP_ORIGIN}/a/${art.id}`;
}

/** A short-lived capability URL for the owner's own preview (works for private artifacts). */
export async function previewUrl(env: Env, art: ArtifactRow, version = 0, ttlMs = 2 * 60 * 60 * 1000): Promise<string> {
	const token = await signToken(env.SESSION_SECRET, {
		a: art.id,
		v: version,
		s: art.share_epoch,
		e: Date.now() + ttlMs,
	} satisfies ContentToken);
	return `${env.CONTENT_ORIGIN}/t/${token}/`;
}

/**
 * Preview URL for one side of the compare view. It names the version explicitly (never 0 = "current"), so a
 * new version published mid-comparison doesn't swap what either side shows.
 */
export async function comparePreviewUrl(env: Env, art: ArtifactRow, version: number, ttlMs = 2 * 60 * 60 * 1000): Promise<string> {
	const token = await signToken(env.SESSION_SECRET, {
		a: art.id,
		v: version,
		s: art.share_epoch,
		e: Date.now() + ttlMs,
		c: 1,
	} satisfies ContentToken);
	return `${env.CONTENT_ORIGIN}/t/${token}/`;
}

// ---------------------------------------------------------------------------
// Comparing versions

export type FileChange = "added" | "removed" | "changed" | "unchanged";

export interface FileComparison {
	path: string;
	status: FileChange;
	/** The file in the left-hand version, or null if it isn't there. */
	from: { content_type: string; size: number } | null;
	to: { content_type: string; size: number } | null;
	/** Every side that has the file is text, so the dashboard can diff it line by line. */
	text: boolean;
}

/**
 * Files are content-addressed, so equal sha256s mean equal bytes; only the hashes are compared, never the files.
 * A renamed file shows as removed plus added: paths are what a page links to, so a move is a real change.
 */
export function compareFileLists(from: FileRow[], to: FileRow[]): FileComparison[] {
	const before = new Map(from.map((f) => [f.path, f]));
	const after = new Map(to.map((f) => [f.path, f]));
	const paths = [...new Set([...before.keys(), ...after.keys()])].sort();
	return paths.map((path) => {
		const a = before.get(path);
		const b = after.get(path);
		const status: FileChange = !a ? "added" : !b ? "removed" : a.sha256 === b.sha256 ? "unchanged" : "changed";
		return {
			path,
			status,
			from: a ? { content_type: a.content_type, size: a.size } : null,
			to: b ? { content_type: b.content_type, size: b.size } : null,
			text: [a, b].every((f) => !f || isTextType(f.content_type)),
		};
	});
}

/** Largest file the dashboard is sent for a line diff. The diff runs in the browser, so this also bounds its work. */
export const MAX_DIFF_BYTES = 1024 * 1024;

const versionNotFound = (version: number) => new ArtifactError(`Version ${version} not found`, 404);

async function getVersion(env: Env, artifactId: string, version: number): Promise<VersionRow> {
	const row = Number.isInteger(version)
		? await env.DB.prepare(`SELECT * FROM artifact_versions WHERE artifact_id = ? AND version = ?`)
				.bind(artifactId, version)
				.first<VersionRow>()
		: null;
	if (!row) throw versionNotFound(version);
	return row;
}

/** Two versions of one artifact: what each one is, a preview URL for each, and which files differ. */
export async function compareVersions(env: Env, art: ArtifactRow, fromVersion: number, toVersion: number) {
	for (const v of [fromVersion, toVersion]) if (!Number.isInteger(v)) throw versionNotFound(v);
	const versionRow = env.DB.prepare(`SELECT * FROM artifact_versions WHERE artifact_id = ? AND version = ?`);
	const fileRows = env.DB.prepare(`SELECT * FROM artifact_files WHERE artifact_id = ? AND version = ?`);
	// One batch, so one snapshot: a version deleted meanwhile is either all there or not found, never without its files.
	const [fromRow, toRow, fromFiles, toFiles] = (await env.DB.batch([
		versionRow.bind(art.id, fromVersion),
		versionRow.bind(art.id, toVersion),
		fileRows.bind(art.id, fromVersion),
		fileRows.bind(art.id, toVersion),
	])) as [D1Result<VersionRow>, D1Result<VersionRow>, D1Result<FileRow>, D1Result<FileRow>];
	const from = fromRow.results[0];
	const to = toRow.results[0];
	if (!from) throw versionNotFound(fromVersion);
	if (!to) throw versionNotFound(toVersion);
	const side = async (v: VersionRow) => ({
		version: v.version,
		entry: v.entry,
		kind: v.kind,
		message: v.message,
		source: v.source,
		model: v.model,
		size_bytes: v.size_bytes,
		file_count: v.file_count,
		created_at: v.created_at,
		preview_url: await comparePreviewUrl(env, art, v.version),
	});
	return {
		from: await side(from),
		to: await side(to),
		files: compareFileLists(fromFiles.results, toFiles.results),
		max_diff_bytes: MAX_DIFF_BYTES,
	};
}

/** One text file from one version, for the dashboard's line diff. */
export async function readTextFile(env: Env, art: ArtifactRow, version: number, path: string): Promise<string> {
	const file = Number.isInteger(version)
		? await env.DB.prepare(`SELECT * FROM artifact_files WHERE artifact_id = ? AND version = ? AND path = ?`)
				.bind(art.id, version, path)
				.first<FileRow>()
		: null;
	if (!file) {
		// A version's row and its files are written and deleted together, so only a missing file leaves the version in doubt.
		await getVersion(env, art.id, version);
		throw new ArtifactError(`No file "${path}" in version ${version}`, 404);
	}
	if (!isTextType(file.content_type)) throw new ArtifactError(`"${path}" isn't a text file`);
	if (file.size > MAX_DIFF_BYTES) throw new ArtifactError(`"${path}" is too big to compare line by line`, 413);
	const obj = await env.FILES.get(blobKey(art.id, file.sha256));
	if (!obj) throw new ArtifactError(`This file's contents are missing`, 404);
	return obj.text();
}

/** Shape returned to API and MCP clients. */
export function serializeArtifact(env: Env, art: ArtifactRow) {
	return {
		id: art.id,
		title: art.title,
		description: art.description,
		kind: art.kind,
		entry: art.entry,
		visibility: art.visibility,
		has_password: !!art.password_hash,
		expires_at: art.expires_at,
		expired: art.expires_at !== null && art.expires_at <= Date.now(),
		/** Temporary: moves to trash at expires_at. */
		delete_on_expiry: !!art.delete_on_expiry,
		version: art.current_version,
		size_bytes: art.size_bytes,
		file_count: art.file_count,
		source: art.source,
		model: art.model,
		tags: parseTags(art.tags_json),
		created_at: art.created_at,
		updated_at: art.updated_at,
		url: publicUrl(env, art),
		dashboard_url: dashboardUrl(env, art),
	};
}

function mb(bytes: number) {
	return `${Math.round(bytes / 1024 / 1024)} MB`;
}
