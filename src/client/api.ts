import { earlyResponse } from "./early.ts";

export type Kind = "html" | "markdown" | "image" | "video" | "audio" | "pdf" | "code" | "text" | "data" | "file";
export type Visibility = "private" | "link" | "password";

export interface Artifact {
	id: string;
	title: string;
	description: string;
	kind: Kind;
	entry: string;
	visibility: Visibility;
	has_password: boolean;
	expires_at: number | null;
	expired: boolean;
	/** Temporary: the artifact moves to trash at expires_at. */
	delete_on_expiry: boolean;
	version: number;
	size_bytes: number;
	file_count: number;
	source: string;
	model: string;
	/** Tag names, sorted. */
	tags: string[];
	created_at: number;
	updated_at: number;
	url: string | null;
	dashboard_url: string;
	preview_url?: string;
	/** Static picture of the artifact for gallery cards (dashboard origin, needs the session); null while there is none. */
	thumbnail_url?: string | null;
}

export interface Tag {
	id: string;
	name: string;
	/** Artifacts with this tag, not counting trash. */
	count: number;
}

/** Same limits as the server's TAG_LIMITS (src/server/tags.ts); the server has the final say. */
export const TAG_MAX_LENGTH = 40;
export const TAGS_PER_ARTIFACT = 20;

export interface TrashedArtifact extends Artifact {
	deleted_at: number;
	/** When the hourly purge deletes it for good. */
	purge_at: number;
}

export interface Version {
	version: number;
	entry: string;
	kind: Kind;
	message: string;
	source: string;
	model: string;
	size_bytes: number;
	file_count: number;
	created_at: number;
}

/** One old version, or every version but the newest `keep`. */
export type PruneTarget = { version: number } | { keep: number };

export interface PruneResult {
	/** Versions deleted (or that would be), newest first. */
	versions: number[];
	/** Storage freed: files no remaining version uses. */
	freed_bytes: number;
}

export interface ArtifactDetail extends Artifact {
	viewing_version: number;
	viewing_entry: string;
	preview_url: string;
	/** The version being viewed, as a .zip download. Expires with preview_url. */
	zip_url: string;
	files: { path: string; content_type: string; size: number }[];
	versions: Version[];
	/** Wrong passwords entered on the share link in the last 24 hours (0 unless password-protected). */
	failed_password_attempts_24h: number;
}

export type FileChange = "added" | "removed" | "changed" | "unchanged";

/** One side of a comparison. `preview_url` is pinned to this version and supports scroll sync. */
export interface CompareSide extends Version {
	preview_url: string;
}

export interface Comparison {
	from: CompareSide;
	to: CompareSide;
	files: {
		path: string;
		status: FileChange;
		from: { content_type: string; size: number } | null;
		to: { content_type: string; size: number } | null;
		/** Text on every side that has it, so it can be diffed line by line. */
		text: boolean;
	}[];
	/** Larger text files aren't sent for a line diff. */
	max_diff_bytes: number;
}

export interface Me {
	user: {
		id: string;
		sub: string;
		email: string | null;
		email_verified: boolean;
		name: string | null;
		picture: string | null;
		roles: string[];
		is_admin: boolean;
		created_at: number;
	};
	session: { created_at: number; expires_at: number; id_token_claims: Record<string, unknown> };
	config: { app_origin: string; content_origin: string; mcp_url: string };
}

/** What counts against the account's storage limit. */
export interface StorageUsage {
	/** Everything the limit counts, old versions and trash included. */
	used_bytes: number;
	/** Artifacts that aren't in trash, with all of their versions. */
	live_bytes: number;
	/** Artifacts in trash; freed when they're deleted for good. */
	trash_bytes: number;
	/** null = no limit. */
	limit_bytes: number | null;
}

export interface Token {
	id: string;
	name: string;
	prefix: string;
	created_at: number;
	last_used_at: number | null;
	/** When the token stops working; null = never. */
	expires_at: number | null;
}

export interface AdminUser {
	id: string;
	sub: string;
	email: string | null;
	name: string | null;
	picture: string | null;
	roles: string[];
	created_at: number;
	last_login_at: number;
	/** Live artifacts only; trash is counted separately. */
	artifact_count: number;
	bytes: number;
	trash_count: number;
	trash_bytes: number;
}

export class ApiError extends Error {
	constructor(
		message: string,
		public status: number,
	) {
		super(message);
	}
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
	const res = await fetch(`/api${path}`, {
		method,
		headers: body !== undefined ? { "content-type": "application/json" } : undefined,
		body: body !== undefined ? JSON.stringify(body) : undefined,
	});
	const data = await res.json().catch(() => ({}));
	if (!res.ok) throw new ApiError((data as { error?: string }).error ?? `Request failed (${res.status})`, res.status);
	return data as T;
}

interface ArtifactList {
	items: Artifact[];
	total: number;
	limit: number;
	offset: number;
	stats: { kind: Kind; n: number; bytes: number }[];
	/** Whether the server captures thumbnails. When it doesn't (local dev), cards fall back to live previews. */
	thumbnails: boolean;
}

function listPath(params: Record<string, string | number | undefined>) {
	const qs = new URLSearchParams();
	for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") qs.set(k, String(v));
	return `/artifacts?${qs}`;
}
const artifactPath = (id: string, version?: number) => `/artifacts/${id}${version ? `?version=${version}` : ""}`;

// The first page's data, requested before the app knows who is signed in (see pageData.ts).
const early = earlyResponse();
const holdEarly = (path: string) => early.hold(path, request("GET", path));
export const loadEarly = {
	list: (params: Parameters<typeof listPath>[0]) => holdEarly(listPath(params)),
	get: (id: string, version?: number) => holdEarly(artifactPath(id, version)),
};
export const dropEarly = early.drop;
/** GET for a page's main data: the early response if it was for this path, the network otherwise. */
const getPage = <T>(path: string) => (early.take(path) as Promise<T> | null) ?? request<T>("GET", path);

export const api = {
	me: () =>
		request<Me>("GET", "/me").catch((err) => {
			// Signed out (or unreachable): no page will ask for its data.
			dropEarly();
			throw err;
		}),
	storage: () => request<StorageUsage>("GET", "/storage"),
	list: (params: Parameters<typeof listPath>[0]) => getPage<ArtifactList>(listPath(params)),
	get: (id: string, version?: number) => getPage<ArtifactDetail>(artifactPath(id, version)),
	update: (id: string, body: { title?: string; description?: string; tags?: string[] }) =>
		request<Artifact>("PATCH", `/artifacts/${id}`, body),
	share: (
		id: string,
		body: {
			visibility?: Visibility;
			password?: string;
			expires_at?: number | null;
			regenerate_link?: boolean;
			delete_on_expiry?: boolean;
		},
	) => request<Artifact>("PUT", `/artifacts/${id}/sharing`, body),
	compare: (id: string, from: number, to: number) =>
		request<Comparison>("GET", `/artifacts/${id}/compare?from=${from}&to=${to}`),
	fileText: (id: string, version: number, path: string) =>
		request<{ text: string }>("GET", `/artifacts/${id}/text?${new URLSearchParams({ version: String(version), path })}`),
	restore: (id: string, version: number) => request<Artifact>("POST", `/artifacts/${id}/restore`, { version }),
	/** What deleting one old version (or all but the newest `keep`) would remove and free, without doing it. */
	estimatePrune: (id: string, target: PruneTarget) =>
		request<PruneResult>(
			"GET",
			`/artifacts/${id}/versions/delete-estimate?${"version" in target ? `version=${target.version}` : `keep=${target.keep}`}`,
		),
	/** `expect`: the versions the user confirmed deleting (required for "keep N"); a 409 if "keep N" now means others. */
	prune: (id: string, target: PruneTarget, expect?: number[]) =>
		"version" in target
			? request<PruneResult>("DELETE", `/artifacts/${id}/versions/${target.version}`)
			: request<PruneResult>("POST", `/artifacts/${id}/versions/prune`, { keep: target.keep, expect }),
	remove: (id: string) => request<{ deleted: string }>("DELETE", `/artifacts/${id}`),
	bulkDelete: (ids: string[]) => request<{ deleted: string[] }>("POST", "/artifacts/bulk-delete", { ids }),
	trash: (offset = 0) =>
		request<{ items: TrashedArtifact[]; total: number; limit: number; offset: number }>(
			"GET",
			`/trash?offset=${offset}`,
		),
	restoreFromTrash: (id: string) => request<Artifact>("POST", `/trash/${id}/restore`),
	deleteForever: (id: string) => request<{ deleted: string }>("DELETE", `/trash/${id}`),
	emptyTrash: () => request<{ deleted: number; remaining: number }>("POST", "/trash/empty"),
	bulkShare: (ids: string[], visibility: "private" | "link") =>
		request<{ updated: number }>("POST", "/artifacts/bulk-sharing", { ids, visibility }),
	bulkTags: (ids: string[], change: { add?: string[]; remove?: string[] }) =>
		request<{ updated: number }>("POST", "/artifacts/bulk-tags", { ids, ...change }),
	tags: () => request<{ items: Tag[] }>("GET", "/tags"),
	/** Renaming to an existing tag's name merges the two (`merged`). */
	renameTag: (id: string, name: string) => request<{ tag: Tag; merged: boolean }>("PATCH", `/tags/${id}`, { name }),
	deleteTag: (id: string) => request<{ deleted: string }>("DELETE", `/tags/${id}`),
	tokens: () => request<{ items: Token[] }>("GET", "/tokens"),
	/** `expiresInDays`: null = never expires. */
	createToken: (name: string, expiresInDays: number | null) =>
		request<{ token: string; item: Token }>("POST", "/tokens", { name, expires_in_days: expiresInDays }),
	revokeToken: (id: string) => request<{ revoked: boolean }>("DELETE", `/tokens/${id}`),
	adminUsers: () => request<{ items: AdminUser[] }>("GET", "/admin/users"),
	adminDeleteUser: (id: string) => request<{ deleted: string }>("DELETE", `/admin/users/${id}`),
	logout: async () => {
		const res = await fetch("/auth/logout", { method: "POST" });
		const data = (await res.json().catch(() => ({ redirect: "/" }))) as { redirect: string };
		return data.redirect;
	},
};

/**
 * Anything that changes tags or which artifacts count toward them (tagging, trash, restore) calls this, so the
 * sidebar's tag list and counts refresh without a page load.
 */
const TAGS_CHANGED = "artifacts:tags-changed";
export function notifyTagsChanged() {
	window.dispatchEvent(new Event(TAGS_CHANGED));
}
export function onTagsChanged(fn: () => void) {
	window.addEventListener(TAGS_CHANGED, fn);
	return () => window.removeEventListener(TAGS_CHANGED, fn);
}

/** Splits typed text into tag names, tidied as the server stores them: commas separate tags, inner spaces stay. */
export function splitTags(text: string): string[] {
	return text
		.split(",")
		.map((t) => t.normalize("NFC").trim().replace(/\s+/g, " "))
		.filter(Boolean);
}

/** Case-insensitive (ASCII) key on the NFC form, matching how the server compares tag names. */
export const tagKey = (name: string) => name.normalize("NFC").replace(/[A-Z]/g, (c) => c.toLowerCase());

export function formatBytes(n: number): string {
	if (n < 1024) return `${n} B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
	if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
	return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** "10 GB", "3.2 GB", "512 KB": shorter than formatBytes, for storage totals and the limit. Matches the server's wording. */
export function formatStorage(bytes: number): string {
	const units = ["B", "KB", "MB", "GB", "TB"];
	let n = bytes;
	let i = 0;
	// One decimal below 10 ("9.8 GB"), whole numbers otherwise ("120 MB", "512 B"); never "10.0".
	const round = (x: number, unit: number) => (unit === 0 || x >= 10 ? Math.round(x) : Math.round(x * 10) / 10);
	// Move up a unit when rounding would reach 1024 too, so it's "1 MB", never "1024 KB".
	while (i < units.length - 1 && round(n, i) >= 1024) {
		n /= 1024;
		i++;
	}
	const shown = String(round(n, i));
	return `${shown} ${units[i]}`;
}

const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
export function timeAgo(ms: number): string {
	const diff = (ms - Date.now()) / 1000;
	const abs = Math.abs(diff);
	if (abs < 45) return "just now";
	if (abs < 3600) return rtf.format(Math.round(diff / 60), "minute");
	if (abs < 86400) return rtf.format(Math.round(diff / 3600), "hour");
	if (abs < 86400 * 30) return rtf.format(Math.round(diff / 86400), "day");
	return new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

export function formatDate(ms: number): string {
	return new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export const KIND_LABEL: Record<Kind, string> = {
	html: "Web page",
	markdown: "Document",
	image: "Image",
	video: "Video",
	audio: "Audio",
	pdf: "PDF",
	code: "Code",
	text: "Text",
	data: "Data",
	file: "File",
};

export const VISIBILITY_LABEL: Record<Visibility, string> = {
	private: "Private",
	link: "Anyone with link",
	password: "Password",
};

/** "mcp:Claude Code laptop" / "cli:Claude Code laptop" → "Claude Code laptop" */
export function sourceLabel(source: string): string {
	return source.replace(/^(mcp|cli):/, "");
}
