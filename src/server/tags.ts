import { ArtifactError } from "./artifacts.ts";
import { randomId } from "./crypto.ts";

/**
 * Tags group artifacts by project. Each user has their own set (`tags`), linked many-to-many through
 * `artifact_tags`. Names are matched case-insensitively (SQLite NOCASE, so ASCII only) and keep the spelling
 * they were first created with, so "Acme" and "acme" from two different agents land on one tag.
 *
 * A tag exists only while something uses it: every write that can drop a link also deletes tags left with no
 * artifacts, trashed ones included. Trashed artifacts keep their tags, so restoring one brings them back.
 */
export const TAG_LIMITS = { maxLength: 40, perArtifact: 20, perAccount: 500 };

export interface TagRow {
	id: string;
	name: string;
	/** Live artifacts with this tag; trash isn't counted. */
	count: number;
}

/**
 * Select-list column with the artifact's tag names as a JSON array. Add it to any `SELECT … FROM artifacts`
 * whose rows reach serializeArtifact.
 */
export const TAGS_COLUMN = `(SELECT json_group_array(t.name) FROM artifact_tags x JOIN tags t ON t.id = x.tag_id
	WHERE x.artifact_id = artifacts.id) AS tags_json`;

/** Tag names from TAGS_COLUMN, sorted the way the sidebar lists them. */
export function parseTags(json: string | null | undefined): string[] {
	if (!json) return [];
	try {
		const names = JSON.parse(json) as unknown;
		return Array.isArray(names) ? names.filter((n): n is string => typeof n === "string").sort(compareTags) : [];
	} catch {
		return [];
	}
}

/** ASCII-only lowercase, to match SQLite's NOCASE when deduplicating in JS. */
const fold = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

export function compareTags(a: string, b: string) {
	const x = fold(a);
	const y = fold(b);
	return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * One tag name, tidied: trimmed, inner whitespace collapsed. Commas aren't allowed because the CLI and the
 * upload API split on them; control characters because they'd be invisible in the dashboard.
 */
export function normalizeTag(raw: unknown): string {
	if (typeof raw !== "string") throw new ArtifactError("Tags must be text");
	const name = raw.normalize("NFC").trim().replace(/\s+/g, " ");
	if (!name) throw new ArtifactError("Tags can't be empty");
	if ([...name].length > TAG_LIMITS.maxLength) {
		throw new ArtifactError(`Tag "${name.slice(0, 20)}…" is too long (max ${TAG_LIMITS.maxLength} characters)`);
	}
	if (/[\p{Cc},]/u.test(name)) throw new ArtifactError(`Tag "${name}" can't contain commas or control characters`);
	return name;
}

/** A list of tag names, validated and deduplicated case-insensitively (the first spelling wins). */
export function cleanTags(raw: unknown, max = TAG_LIMITS.perArtifact): string[] {
	if (!Array.isArray(raw)) throw new ArtifactError("tags must be a list of names");
	const out = new Map<string, string>();
	for (const item of raw) {
		const name = normalizeTag(item);
		if (!out.has(fold(name))) out.set(fold(name), name);
	}
	if (out.size > max) throw new ArtifactError(`An artifact can have at most ${max} tags`);
	return [...out.values()];
}

/** Matches a tag-name filter the way names are stored, without rejecting odd input: it just finds nothing. */
export function tagFilter(raw: string | undefined): string | undefined {
	const name = raw?.normalize("NFC").trim().replace(/\s+/g, " ");
	return name || undefined;
}

export interface TagChange {
	/** Replace each artifact's tags with exactly these. */
	set?: string[];
	/** Add these, keeping the rest. */
	add?: string[];
	/** Remove these, keeping the rest. */
	remove?: string[];
}

/**
 * Statements that apply a tag change to some of the user's artifacts, to run in one batch (one transaction) with
 * whatever else the caller is writing. Artifacts that aren't the user's are skipped by the SQL itself, and so are
 * trashed ones unless `includeTrash`: a create or update passes that, because its own writes in the same batch
 * don't look at trash either, and the tags must land wherever the new version does. Names must already be cleaned.
 * The limits are checked inside the transaction through `tag_guard`, so parallel requests can't each squeeze past
 * them; tagLimitError turns its failure into a message.
 */
export function tagStatements(
	db: D1Database,
	userId: string,
	artifactIds: string[],
	change: TagChange,
	opts: { includeTrash?: boolean } = {},
): D1PreparedStatement[] {
	const ids = JSON.stringify(artifactIds);
	const linking = change.set ?? change.add ?? [];
	const now = Date.now();
	const live = opts.includeTrash ? "" : "AND deleted_at IS NULL";
	const owned = `SELECT id FROM artifacts WHERE user_id = ?1 ${live} AND id IN (SELECT value FROM json_each(?2))`;
	const named = `SELECT t.id FROM tags t JOIN json_each(?3) j ON t.name = j.value COLLATE NOCASE WHERE t.user_id = ?1`;
	const out: D1PreparedStatement[] = [];
	for (const name of linking) {
		out.push(
			db
				.prepare(`INSERT INTO tags (id, user_id, name, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`)
				.bind(randomId(12), userId, name, now),
		);
	}
	if (change.set) {
		out.push(
			db
				.prepare(`DELETE FROM artifact_tags WHERE artifact_id IN (${owned}) AND tag_id NOT IN (${named})`)
				.bind(userId, ids, JSON.stringify(change.set)),
		);
	}
	if (change.remove?.length) {
		out.push(
			db
				.prepare(`DELETE FROM artifact_tags WHERE artifact_id IN (${owned}) AND tag_id IN (${named})`)
				.bind(userId, ids, JSON.stringify(change.remove)),
		);
	}
	if (linking.length) {
		out.push(
			db
				.prepare(`INSERT OR IGNORE INTO artifact_tags (artifact_id, tag_id) SELECT a.id, n.id FROM (${owned}) a, (${named}) n`)
				.bind(userId, ids, JSON.stringify(linking)),
		);
	}
	out.push(pruneTags(db, userId));
	if (linking.length) {
		out.push(
			db
				.prepare(
					`INSERT INTO tag_guard (account_ok, artifact_ok) SELECT
					   (SELECT COUNT(*) FROM tags WHERE user_id = ?1) <= ?3,
					   NOT EXISTS (SELECT 1 FROM artifact_tags WHERE artifact_id IN (SELECT value FROM json_each(?2))
					     GROUP BY artifact_id HAVING COUNT(*) > ?4)`,
				)
				.bind(userId, ids, TAG_LIMITS.perAccount, TAG_LIMITS.perArtifact),
			db.prepare(`DELETE FROM tag_guard`),
		);
	}
	return out;
}

/** Deletes the user's tags that no artifact (live or trashed) uses any more. */
export function pruneTags(db: D1Database, userId: string): D1PreparedStatement {
	return db
		.prepare(`DELETE FROM tags WHERE user_id = ? AND NOT EXISTS (SELECT 1 FROM artifact_tags x WHERE x.tag_id = tags.id)`)
		.bind(userId);
}

/** The caller-facing error for a batch that tag_guard stopped, or null if `err` is something else. */
export function tagLimitError(err: unknown): ArtifactError | null {
	const msg = String(err);
	if (msg.includes("tags_per_account")) {
		return new ArtifactError(
			`This account has reached its ${TAG_LIMITS.perAccount} tags. Reuse existing tags, or delete some on the dashboard.`,
		);
	}
	if (msg.includes("tags_per_artifact")) return new ArtifactError(`An artifact can have at most ${TAG_LIMITS.perArtifact} tags`);
	return null;
}

/** Runs a batch of tag statements, translating a limit failure. */
async function runTagBatch(db: D1Database, statements: D1PreparedStatement[]) {
	try {
		return await db.batch(statements);
	} catch (err) {
		throw tagLimitError(err) ?? err;
	}
}

// ---------------------------------------------------------------------------
// Dashboard operations

export async function listTags(env: Env, userId: string): Promise<TagRow[]> {
	const { results } = await env.DB.prepare(
		`SELECT t.id, t.name, COUNT(a.id) AS count FROM tags t
		 LEFT JOIN artifact_tags x ON x.tag_id = t.id
		 LEFT JOIN artifacts a ON a.id = x.artifact_id AND a.deleted_at IS NULL
		 WHERE t.user_id = ? GROUP BY t.id ORDER BY t.name COLLATE NOCASE`,
	)
		.bind(userId)
		.all<TagRow>();
	return results;
}

/**
 * Adds and/or removes tags on many artifacts at once. Returns how many of `ids` were live artifacts of this user,
 * counted in the same transaction as the change so it can't include one trashed in between.
 */
export async function bulkTag(env: Env, userId: string, ids: string[], change: { add?: string[]; remove?: string[] }) {
	const add = cleanTags(change.add ?? []);
	// Removing can name every tag on the selection, which may be more than one artifact may carry.
	const remove = cleanTags(change.remove ?? [], TAG_LIMITS.perAccount);
	const count = env.DB.prepare(
		`SELECT COUNT(*) AS n FROM artifacts WHERE user_id = ? AND deleted_at IS NULL AND id IN (SELECT value FROM json_each(?))`,
	).bind(userId, JSON.stringify(ids));
	if (!add.length && !remove.length) return (await count.first<{ n: number }>())?.n ?? 0;
	const results = await runTagBatch(env.DB, [count, ...tagStatements(env.DB, userId, ids, { add, remove })]);
	return (results[0]?.results[0] as { n: number } | undefined)?.n ?? 0;
}

/**
 * Renames a tag. Renaming it to another tag's name merges the two: that tag's artifacts gain this one's, and
 * this one is deleted. Returns the tag that now carries the name.
 */
export async function renameTag(
	env: Env,
	userId: string,
	tagId: string,
	rawName: unknown,
): Promise<{ tag: TagRow; merged: boolean }> {
	const name = normalizeTag(rawName);
	const tag = await env.DB.prepare(`SELECT id FROM tags WHERE id = ? AND user_id = ?`)
		.bind(tagId, userId)
		.first<{ id: string }>();
	if (!tag) throw new ArtifactError("Tag not found", 404);
	const other = await env.DB.prepare(`SELECT id FROM tags WHERE user_id = ? AND name = ? COLLATE NOCASE AND id != ?`)
		.bind(userId, name, tagId)
		.first<{ id: string }>();
	const changedElsewhere = new ArtifactError("That tag was just changed elsewhere; try again", 409);
	try {
		if (other) {
			// Both steps only run if the target still has the name it was found by; if it was renamed in the meantime,
			// this tag's artifacts must not be moved onto it.
			const stillNamed = `EXISTS (SELECT 1 FROM tags WHERE id = ?1 AND user_id = ?3 AND name = ?4 COLLATE NOCASE)`;
			const [, removed] = await env.DB.batch([
				env.DB.prepare(
					`INSERT OR IGNORE INTO artifact_tags (artifact_id, tag_id)
					 SELECT artifact_id, ?1 FROM artifact_tags WHERE tag_id = ?2 AND ${stillNamed}`,
				).bind(other.id, tagId, userId, name),
				env.DB.prepare(`DELETE FROM tags WHERE id = ?2 AND user_id = ?3 AND ${stillNamed}`).bind(other.id, tagId, userId, name),
			]);
			if (!removed.meta.changes) throw changedElsewhere;
		} else {
			await env.DB.prepare(`UPDATE tags SET name = ? WHERE id = ? AND user_id = ?`).bind(name, tagId, userId).run();
		}
	} catch (err) {
		if (String(err).includes("UNIQUE")) throw changedElsewhere;
		throw err;
	}
	const target = other?.id ?? tagId;
	const row = (await listTags(env, userId)).find((t) => t.id === target);
	if (!row) throw new ArtifactError("Tag not found", 404);
	return { tag: row, merged: !!other };
}

/** Deletes a tag. Its artifacts stay; they just lose the tag. */
export async function deleteTag(env: Env, userId: string, tagId: string): Promise<void> {
	const res = await env.DB.prepare(`DELETE FROM tags WHERE id = ? AND user_id = ?`).bind(tagId, userId).run();
	if (!res.meta.changes) throw new ArtifactError("Tag not found", 404);
}
