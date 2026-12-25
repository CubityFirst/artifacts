import { createMcpHandler, isLegacyRequest, McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
	ArtifactError,
	type ArtifactRow,
	blobKey,
	createArtifact,
	editArtifactFile,
	getOwnedArtifact,
	LIMITS,
	listArtifacts,
	listFiles,
	listTrash,
	listVersions,
	MAX_EXPIRY_DAYS,
	restoreFromTrash,
	restoreVersion,
	serializeArtifact,
	setSharing,
	TEMPORARY_DEFAULT_DAYS,
	TRASH_TTL_MS,
	trashArtifact,
	updateArtifact,
} from "./artifacts.ts";
import type { User } from "./auth.ts";
import { isTextType } from "./mime.ts";
import { scheduleThumbnail } from "./thumbnails.ts";
import { authenticateBearer, type TokenRow } from "./tokens.ts";

const CORS = {
	"access-control-allow-origin": "*",
	"access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
	"access-control-allow-headers": "authorization, content-type, mcp-session-id, mcp-protocol-version, mcp-method, mcp-name, last-event-id",
	"access-control-expose-headers": "mcp-session-id, www-authenticate",
	"access-control-max-age": "86400",
};

export async function handleMcp(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
	const auth = await authenticateBearer(env, request, ctx);
	if (!auth) {
		return Response.json(
			{
				jsonrpc: "2.0",
				error: {
					code: -32001,
					message: `Unauthorized. Create an access token at ${env.APP_ORIGIN}/settings and send it as "Authorization: Bearer <token>".`,
				},
				id: null,
			},
			{ status: 401, headers: { ...CORS, "www-authenticate": `Bearer realm="artifacts"` } },
		);
	}
	// GET asks for a stream of server-sent messages. A stateless server never has any to send, so the stream would only
	// carry keep-alives for as long as the client's session lasts. The spec's answer for "no stream here" is a 405.
	if (request.method === "GET") {
		return Response.json(
			{ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed. This server offers no event stream; use POST." }, id: null },
			{ status: 405, headers: { ...CORS, allow: "POST, OPTIONS" } },
		);
	}
	// Stateless: a fresh server per request, JSON responses (no SSE needed for tools).
	const server = () => buildServer(env, ctx, auth.user, auth.token);
	let response: Response;
	if (await isLegacyRequest(request)) {
		// Clients from before protocol 2026-07-28. createMcpHandler can serve them too, but only as an event stream.
		const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
		await server().connect(transport);
		response = await transport.handleRequest(request);
	} else {
		response = await createMcpHandler(server, { legacy: "reject" }).fetch(request);
	}
	const headers = new Headers(response.headers);
	for (const [k, v] of Object.entries(CORS)) headers.set(k, v);
	let body: BodyInit | null = response.body;
	if (response.headers.get("content-type")?.includes("application/json")) {
		const text = await response.text();
		body = text.includes('"tools"') ? slimToolList(text) : text;
		headers.delete("content-length");
	}
	return new Response(body, { status: response.status, headers });
}

// Every tools/list goes into each client's context, so drop SDK boilerplate the model doesn't need:
// `$schema`, `execution.taskSupport`, and zod's ±2^53 bounds on integers.
function slimToolList(text: string): string {
	let msg: { result?: { tools?: Array<Record<string, unknown>> } };
	try {
		msg = JSON.parse(text);
	} catch {
		return text;
	}
	const tools = msg.result?.tools;
	if (!Array.isArray(tools)) return text;
	const clean = (node: unknown): void => {
		if (!node || typeof node !== "object") return;
		const o = node as Record<string, unknown>;
		delete o.$schema;
		if (o.minimum === Number.MIN_SAFE_INTEGER) delete o.minimum;
		if (o.maximum === Number.MAX_SAFE_INTEGER) delete o.maximum;
		for (const v of Object.values(o)) clean(v);
	};
	for (const tool of tools) {
		delete tool.execution;
		clean(tool.inputSchema);
	}
	return JSON.stringify(msg);
}

const fileSchema = z.object({
	path: z.string().describe('Relative path, e.g. "index.html", "assets/app.js".'),
	content: z.string().optional().describe('Text, or base64 if encoding is "base64". Omit when using url.'),
	encoding: z.enum(["utf8", "base64"]).optional().describe('"base64" for binary. Default "utf8".'),
	url: z.string().optional().describe("http(s) URL to fetch instead of content (good for large media)."),
	content_type: z.string().optional().describe("MIME type. Default: from the extension."),
});

const VISIBILITY = ["private", "link", "password"] as const;
const VISIBILITY_TEXT = '"private" (owner only), "link" (anyone with the URL) or "password" (URL + password).';
const MODEL_TEXT = "Your model id.";
const MESSAGE_TEXT = "Change note for version history.";
const TRASH_DAYS = Math.round(TRASH_TTL_MS / (24 * 60 * 60 * 1000));
const TAGS = z.array(z.string());

function ok(data: unknown) {
	return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

/** Only errors written for callers are passed on; anything unexpected is logged and reported without its details. */
function fail(err: unknown) {
	const message = err instanceof ArtifactError ? err.message : "Something went wrong on the server. Try again.";
	return { content: [{ type: "text" as const, text: `Error: ${message}` }], isError: true };
}

function wrap<A>(fn: (args: A) => Promise<unknown>) {
	return async (args: A) => {
		try {
			return ok(await fn(args));
		} catch (err) {
			if (!(err instanceof ArtifactError)) console.error("MCP tool error:", err);
			return fail(err);
		}
	};
}

function buildServer(env: Env, ctx: ExecutionContext, user: User, token: TokenRow) {
	/** Tools that create a version hand the artifact through here, so its thumbnail is captured in the background. */
	const published = (art: ArtifactRow) => {
		scheduleThumbnail(env, ctx, art);
		return serializeArtifact(env, art);
	};
	const server = new McpServer(
		{ name: "artifacts", title: "Artifacts", version: "1.0.0" },
		{
			// The tools never change, so there is nothing for a client to hold a subscription open for.
			capabilities: { tools: { listChanged: false } },
			instructions:
				"Hosts files and sites you publish for the user to view and share. Create with publish_artifact; change with " +
				"edit_artifact_file (text find/replace) or update_artifact (files, title, entry). File changes create a new version. " +
				'Link site files with relative URLs ("style.css", not "/style.css"). ' +
				"For a one-off hand-off the user wants as a link (a .zip, a build, an export), temporary: true shares it by link " +
				"and moves it to trash after 7 days.",
		},
	);
	const source = `mcp:${token.name}`;

	server.registerTool(
		"publish_artifact",
		{
			title: "Publish artifact",
			description:
				"Publish a new artifact: one file or a multi-file site (HTML, Markdown, images, media, PDF, data, code). " +
				`Max ${LIMITS.maxFileBytes / 1024 / 1024} MB per file, ${LIMITS.maxArtifactBytes / 1024 / 1024} MB total. ` +
				"Returns id, dashboard_url, and url if shared.",
			inputSchema: {
				title: z.string().describe("Short title."),
				description: z.string().optional().describe("One or two sentences."),
				files: z.array(fileSchema).min(1),
				entry: z.string().optional().describe("File that opens first. Default: index.html, README.md, then the first top-level file."),
				visibility: z
					.enum(VISIBILITY)
					.optional()
					.describe('Default "private" (owner only), or "link" when temporary. "link": anyone with the URL. "password": URL + password.'),
				password: z.string().optional().describe(`Only with visibility "password", which requires it; at least ${LIMITS.minPassword} characters.`),
				temporary: z
					.boolean()
					.optional()
					.describe(
						`For hand-offs like a .zip to download: moves to trash when it expires (default ${TEMPORARY_DEFAULT_DAYS} days). ` +
							'Default visibility becomes "link".',
					),
				expires_in_days: z
					.number()
					.positive()
					.max(MAX_EXPIRY_DAYS)
					.optional()
					.describe("The link stops working after this many days. Without temporary, the artifact itself is kept."),
				tags: TAGS.optional().describe('Group by project, e.g. ["acme-site"]. Matching names are reused.'),
				model: z.string().optional().describe(MODEL_TEXT),
			},
			annotations: { destructiveHint: false, openWorldHint: true },
		},
		wrap(async (args) => {
			return published(await createArtifact(env, user.id, { ...args, source, message: "Created" }));
		}),
	);

	server.registerTool(
		"update_artifact",
		{
			title: "Update artifact",
			description:
				"Add/replace files, delete files, and/or change title, description or entry. Unlisted files are kept unless replace_all. " +
				"Changing files or entry creates a version; title/description alone doesn't. Roll back with restore_version.",
			inputSchema: {
				id: z.string(),
				files: z.array(fileSchema).optional().describe("Files to add or overwrite."),
				delete_paths: z.array(z.string()).optional(),
				replace_all: z.boolean().optional().describe("New version contains only `files`."),
				restore_version: z
					.number()
					.int()
					.min(1)
					.optional()
					.describe("Roll back: new version copying this version's files and entry. Only message and model may accompany it."),
				title: z.string().optional(),
				description: z.string().optional(),
				entry: z.string().optional().describe("File that opens first; must exist."),
				tags: TAGS.optional().describe("Replaces all tags; [] removes them."),
				message: z.string().optional().describe(MESSAGE_TEXT),
				model: z.string().optional().describe(MODEL_TEXT),
			},
			annotations: { destructiveHint: false, idempotentHint: false },
		},
		wrap(async ({ id, restore_version, ...args }) => {
			if (restore_version === undefined) {
				return published(await updateArtifact(env, user.id, id, { ...args, source }));
			}
			const { message, model, files, delete_paths, replace_all, entry, title, description, tags } = args;
			const other = [entry, title, description, tags].some((v) => v !== undefined);
			if (files?.length || delete_paths?.length || replace_all || other) {
				throw new ArtifactError("restore_version can only be combined with message and model");
			}
			return published(await restoreVersion(env, user.id, id, restore_version, { message, model, source }));
		}),
	);

	server.registerTool(
		"edit_artifact_file",
		{
			title: "Edit artifact file",
			description:
				"Exact find-and-replace in one text file, creating a new version. Each old_str must match exactly once " +
				"(add context to make it unique). Edits apply in order, all or nothing. " +
				`Files up to ${LIMITS.maxEditBytes / 1024 / 1024} MB; replace bigger ones with update_artifact.`,
			inputSchema: {
				id: z.string(),
				path: z.string(),
				edits: z.array(z.object({ old_str: z.string(), new_str: z.string() })).min(1),
				message: z.string().optional().describe(MESSAGE_TEXT),
				model: z.string().optional().describe(MODEL_TEXT),
			},
			annotations: { destructiveHint: false, idempotentHint: false },
		},
		wrap(async ({ id, path, edits, message, model }) =>
			published(await editArtifactFile(env, user.id, id, path, edits, { message, source, model })),
		),
	);

	server.registerTool(
		"get_artifact",
		{
			title: "Get artifact",
			description: "Get metadata, file list and version history. Use include_content to read text files.",
			inputSchema: {
				id: z.string(),
				include_content: z
					.union([z.boolean(), z.array(z.string())])
					.optional()
					.describe("true for all text files (200 KB max total), or a list of paths."),
				version: z.number().int().min(1).optional().describe("Version number (1 = first). Default: current."),
			},
			annotations: { readOnlyHint: true },
		},
		wrap(async ({ id, include_content, version }) => {
			const art = await getOwnedArtifact(env, user.id, id);
			const v = version ?? art.current_version;
			const [files, versions] = await Promise.all([listFiles(env, id, v), listVersions(env, id)]);
			if (!versions.some((x) => x.version === v)) throw new ArtifactError(`Version ${v} not found`, 404);
			const wanted = Array.isArray(include_content) ? new Set(include_content) : null;
			let budget = 200 * 1024;
			// Read together, but the budget is spent before the first await, so which files fit still follows their order.
			const out = await Promise.all(
				files.map(async (f) => {
					const entry: Record<string, unknown> = { path: f.path, content_type: f.content_type, size: f.size };
					const want = include_content === true ? isTextType(f.content_type) : !!wanted?.has(f.path);
					if (want) {
						if (!isTextType(f.content_type)) entry.content_omitted = "binary file";
						else if (f.size > budget) entry.content_omitted = "over the 200 KB read budget; request this path on its own";
						else {
							budget -= f.size;
							const obj = await env.FILES.get(blobKey(id, f.sha256));
							entry.content = (await obj?.text()) ?? "";
						}
					}
					return entry;
				}),
			);
			return {
				...serializeArtifact(env, art),
				viewing_version: v,
				files: out,
				versions: versions.map((x) => ({
					version: x.version,
					message: x.message,
					source: x.source,
					model: x.model,
					created_at: x.created_at,
				})),
			};
		}),
	);

	// Trash is listed through list_artifacts rather than its own tool: every tool's schema costs context in every
	// session, and one flag on a tool agents already know is cheaper than a second listing tool.
	server.registerTool(
		"list_artifacts",
		{
			title: "List artifacts",
			description: "List or search your artifacts, most recently updated first. Returns total for paging.",
			inputSchema: {
				query: z.string().optional().describe("Substring of title, description or entry file name."),
				kind: z
					.enum(["html", "markdown", "image", "video", "audio", "pdf", "code", "text", "data", "file"])
					.optional(),
				trash: z
					.boolean()
					.optional()
					.describe("true: list deleted artifacts instead, newest first, with when each is purged. No query or kind."),
				tag: z.string().optional(),
				limit: z.number().int().min(1).max(100).optional().describe("Default 25."),
				offset: z.number().int().min(0).optional(),
			},
			annotations: { readOnlyHint: true },
		},
		wrap(async ({ query, kind, tag, trash, limit, offset }) => {
			if (trash) {
				// Silently ignoring a filter would return the whole trash and look like a match.
				if (query !== undefined || kind !== undefined || tag !== undefined) {
					throw new ArtifactError("query, kind and tag can't be combined with trash");
				}
				const res = await listTrash(env, user.id, { limit: limit ?? 25, offset });
				return {
					total: res.total,
					offset: res.offset,
					items: res.items.map((a) => ({
						id: a.id,
						title: a.title,
						kind: a.kind,
						deleted_at: new Date(a.deleted_at!).toISOString(),
						purge_at: new Date(a.deleted_at! + TRASH_TTL_MS).toISOString(),
					})),
				};
			}
			const res = await listArtifacts(env, user.id, { q: query, kind, tag, limit: limit ?? 25, offset });
			return { total: res.total, offset: res.offset, items: res.items.map((a) => serializeArtifact(env, a)) };
		}),
	);

	server.registerTool(
		"set_artifact_sharing",
		{
			title: "Set artifact sharing",
			description:
				"Change who can open an artifact. Omitted fields keep their current values; leaving \"password\" clears the password. " +
				"Returns the current url.",
			inputSchema: {
				id: z.string(),
				visibility: z.enum(VISIBILITY).optional().describe(VISIBILITY_TEXT),
				password: z
					.string()
					.optional()
					.describe(`Only with visibility "password"; required when switching to it. At least ${LIMITS.minPassword} characters.`),
				expires_at: z
					.string()
					.nullable()
					.optional()
					.describe("ISO 8601 time when sharing stops; null = never (also cancels delete_on_expiry)."),
				regenerate_link: z.boolean().optional().describe("New URL; the old one and unlocked links stop working."),
				delete_on_expiry: z
					.boolean()
					.optional()
					.describe("true: move the artifact to trash once it expires (needs an expiry). false: keep it."),
			},
			annotations: { destructiveHint: true, idempotentHint: false },
		},
		wrap(async ({ id, expires_at, ...rest }) => {
			let expires: number | null | undefined;
			if (expires_at === null) expires = null;
			else if (expires_at !== undefined) {
				expires = Date.parse(expires_at);
				if (Number.isNaN(expires)) throw new ArtifactError("expires_at must be an ISO 8601 date-time");
			}
			return serializeArtifact(env, await setSharing(env, user.id, id, { ...rest, expires_at: expires }));
		}),
	);

	server.registerTool(
		"delete_artifact",
		{
			title: "Delete artifact",
			description: `Moves to trash; links stop working. Undo within ${TRASH_DAYS} days with restore_artifact (it comes back private).`,
			inputSchema: { id: z.string() },
			annotations: { destructiveHint: true, idempotentHint: true },
		},
		wrap(async ({ id }) => {
			const art = await trashArtifact(env, user.id, id);
			return { deleted: art.id, title: art.title, purge_at: new Date(art.deleted_at! + TRASH_TTL_MS).toISOString() };
		}),
	);

	server.registerTool(
		"restore_artifact",
		{
			title: "Restore artifact",
			description:
				"Bring back a deleted artifact from trash (find ids with list_artifacts trash: true). It comes back private and " +
				"its old links stay dead, so tell the user; share it again with set_artifact_sharing.",
			inputSchema: { id: z.string() },
			annotations: { destructiveHint: false, idempotentHint: false },
		},
		wrap(async ({ id }) => {
			const art = await restoreFromTrash(env, user.id, id);
			// Deleting made it private and revoked every link (trashArtifact); spell that out so the agent passes it on.
			// Re-sharing reuses the old URL unless regenerate_link, which is worth knowing before sharing it again.
			let note =
				"Restored as private. Its share link and any password or preview links stopped working when it was deleted. " +
				"To share it again, call set_artifact_sharing; that brings back the same URL unless regenerate_link is true.";
			if (art.expires_at !== null && art.expires_at <= Date.now()) {
				// Typical for a temporary artifact the cron trashed: re-sharing alone would give a link that's already expired.
				note += " Its sharing expiry has passed, so also set expires_at (null for never) when sharing it again.";
			} else if (art.delete_on_expiry && art.expires_at !== null) {
				// The restore is already committed, so formatting the date must not throw: the dashboard API accepts any
				// finite future expiry, including ones past the range Date can represent.
				const at = new Date(art.expires_at);
				const when = Number.isNaN(at.getTime()) ? "when it expires" : `at ${at.toISOString()}`;
				// A new share ends at the expiry itself; the move to trash waits for the next hourly sweep.
				note +=
					` It is still temporary: if shared again, the link stops working ${when}, and the next hourly sweep after that ` +
					"moves it back to trash.";
			}
			return { ...serializeArtifact(env, art), note };
		}),
	);

	return server;
}
