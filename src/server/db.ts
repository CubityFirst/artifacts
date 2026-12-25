/**
 * D1 schema, applied lazily by the Worker itself (once per isolate) so local dev,
 * previews and production all converge without a separate migration step.
 * Append new migrations to the end; never edit a shipped one.
 */

/**
 * Sets every artifact's stored_bytes from its files: the size of each distinct sha256, counted at its first
 * (version, path) occurrence. Uses the artifact_files_blob index, so it stays linear in the number of files.
 */
export const STORED_BYTES_BACKFILL = `UPDATE artifacts SET stored_bytes = (
	SELECT COALESCE(SUM(f.size), 0) FROM artifact_files f
	WHERE f.artifact_id = artifacts.id AND NOT EXISTS (
		SELECT 1 FROM artifact_files g
		WHERE g.artifact_id = f.artifact_id AND g.sha256 = f.sha256
		  AND (g.version < f.version OR (g.version = f.version AND g.path < f.path))
	)
)`;

/** STORED_BYTES_BACKFILL for one artifact (bind its id), e.g. after some of its versions were deleted. */
export const RECOMPUTE_STORED_BYTES = `${STORED_BYTES_BACKFILL} WHERE id = ?`;

/**
 * Ends every link a visitor has already unlocked with a password. Links issued before this migration don't
 * carry the marker that ties them to the share's expiry, so they are revoked once; visitors enter the password again.
 */
export const REVOKE_PASSWORD_LINKS = `UPDATE artifacts SET share_epoch = share_epoch + 1 WHERE visibility = 'password'`;

const MIGRATIONS: string[][] = [
	[
		`CREATE TABLE IF NOT EXISTS users (
			id TEXT PRIMARY KEY,
			sub TEXT NOT NULL UNIQUE,
			email TEXT,
			email_verified INTEGER NOT NULL DEFAULT 0,
			name TEXT,
			picture TEXT,
			roles TEXT NOT NULL DEFAULT '[]',
			created_at INTEGER NOT NULL,
			last_login_at INTEGER NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS sessions (
			id_hash TEXT PRIMARY KEY,
			user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			id_token TEXT,
			claims TEXT NOT NULL DEFAULT '{}',
			created_at INTEGER NOT NULL,
			expires_at INTEGER NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id)`,
		`CREATE TABLE IF NOT EXISTS auth_flows (
			id TEXT PRIMARY KEY,
			state TEXT NOT NULL,
			nonce TEXT NOT NULL,
			code_verifier TEXT NOT NULL,
			return_to TEXT NOT NULL,
			created_at INTEGER NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS api_tokens (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			name TEXT NOT NULL,
			token_hash TEXT NOT NULL UNIQUE,
			prefix TEXT NOT NULL,
			created_at INTEGER NOT NULL,
			last_used_at INTEGER
		)`,
		`CREATE INDEX IF NOT EXISTS api_tokens_user ON api_tokens(user_id)`,
		`CREATE TABLE IF NOT EXISTS artifacts (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			slug TEXT NOT NULL UNIQUE,
			title TEXT NOT NULL,
			description TEXT NOT NULL DEFAULT '',
			kind TEXT NOT NULL,
			entry TEXT NOT NULL,
			visibility TEXT NOT NULL DEFAULT 'private',
			password_hash TEXT,
			share_epoch INTEGER NOT NULL DEFAULT 0,
			expires_at INTEGER,
			current_version INTEGER NOT NULL,
			size_bytes INTEGER NOT NULL DEFAULT 0,
			file_count INTEGER NOT NULL DEFAULT 0,
			source TEXT NOT NULL DEFAULT '',
			model TEXT NOT NULL DEFAULT '',
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS artifacts_user_updated ON artifacts(user_id, updated_at DESC)`,
		`CREATE TABLE IF NOT EXISTS artifact_versions (
			artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
			version INTEGER NOT NULL,
			entry TEXT NOT NULL,
			kind TEXT NOT NULL,
			message TEXT NOT NULL DEFAULT '',
			source TEXT NOT NULL DEFAULT '',
			model TEXT NOT NULL DEFAULT '',
			size_bytes INTEGER NOT NULL,
			file_count INTEGER NOT NULL,
			created_at INTEGER NOT NULL,
			PRIMARY KEY (artifact_id, version)
		)`,
		`CREATE TABLE IF NOT EXISTS artifact_files (
			artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
			version INTEGER NOT NULL,
			path TEXT NOT NULL,
			content_type TEXT NOT NULL,
			size INTEGER NOT NULL,
			sha256 TEXT NOT NULL,
			PRIMARY KEY (artifact_id, version, path)
		)`,
		`CREATE TABLE IF NOT EXISTS meta (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL
		)`,
	],
	// Password attempt limiting on shared links (throttle.ts). `client` is a truncated HMAC of the visitor's
	// IP, or "*" for the artifact-wide window. The hourly cron prunes both tables.
	[
		`CREATE TABLE IF NOT EXISTS password_throttle (
			artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
			client TEXT NOT NULL,
			failures INTEGER NOT NULL,
			locked_until INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			nonce TEXT NOT NULL,
			PRIMARY KEY (artifact_id, client)
		)`,
		`CREATE INDEX IF NOT EXISTS password_throttle_updated ON password_throttle(updated_at)`,
		`CREATE TABLE IF NOT EXISTS password_failures (
			artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
			hour INTEGER NOT NULL,
			n INTEGER NOT NULL,
			PRIMARY KEY (artifact_id, hour)
		)`,
		`CREATE INDEX IF NOT EXISTS password_failures_hour ON password_failures(hour)`,
	],
	// Trash: a non-null deleted_at hides the artifact everywhere except the Trash view until the cron purges it.
	[
		`ALTER TABLE artifacts ADD COLUMN deleted_at INTEGER`,
		`CREATE INDEX IF NOT EXISTS artifacts_trash ON artifacts(deleted_at) WHERE deleted_at IS NOT NULL`,
	],
	// Access tokens can expire. Storage is metered per artifact for the per-account limit: stored_bytes counts
	// each distinct file once across all of the artifact's versions, and new versions add to it (artifacts.ts).
	[
		`ALTER TABLE api_tokens ADD COLUMN expires_at INTEGER`,
		`CREATE INDEX IF NOT EXISTS artifact_files_blob ON artifact_files(artifact_id, sha256)`,
		`ALTER TABLE artifacts ADD COLUMN stored_bytes INTEGER NOT NULL DEFAULT 0`,
		STORED_BYTES_BACKFILL,
		// Always empty: an insert here is how a version's transaction checks the account's storage limit
		// (writeVersion in artifacts.ts). The CHECK aborts the batch when the version would not fit.
		`CREATE TABLE IF NOT EXISTS storage_guard (within_limit INTEGER NOT NULL CHECK (within_limit = 1))`,
		// One file-changing update per artifact at a time (withWriteLock in artifacts.ts).
		`CREATE TABLE IF NOT EXISTS artifact_write_locks (
			artifact_id TEXT PRIMARY KEY REFERENCES artifacts(id) ON DELETE CASCADE,
			holder TEXT NOT NULL,
			expires_at INTEGER NOT NULL
		)`,
		REVOKE_PASSWORD_LINKS,
	],
	// Temporary artifacts: with delete_on_expiry = 1, the hourly cron moves the artifact to trash once expires_at passes.
	[
		`ALTER TABLE artifacts ADD COLUMN delete_on_expiry INTEGER NOT NULL DEFAULT 0`,
		`CREATE INDEX IF NOT EXISTS artifacts_temporary ON artifacts(expires_at) WHERE delete_on_expiry = 1 AND deleted_at IS NULL`,
	],
	// Gallery thumbnails (thumbnails.ts). thumb_version is the version the stored screenshot shows (NULL = none, so
	// existing artifacts start without one and get backfilled); thumb_key is its R2 object. thumb_lease keeps two
	// captures off one artifact; the failure columns stop retrying a version that keeps failing.
	[
		`ALTER TABLE artifacts ADD COLUMN thumb_version INTEGER`,
		`ALTER TABLE artifacts ADD COLUMN thumb_lease INTEGER`,
		`ALTER TABLE artifacts ADD COLUMN thumb_failed_version INTEGER`,
		`ALTER TABLE artifacts ADD COLUMN thumb_failures INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE artifacts ADD COLUMN thumb_failed_at INTEGER`,
		`ALTER TABLE artifacts ADD COLUMN thumb_key TEXT`,
	],
	// Always empty, like storage_guard: an insert here is how a transaction checks that its request still holds the
	// artifact's write lock (WriteLock.fence in artifacts.ts). Old versions can now be deleted, so a request whose lock
	// expired mustn't commit a version pointing at files that a delete removed in the meantime.
	[`CREATE TABLE IF NOT EXISTS write_lock_guard (held INTEGER NOT NULL, CONSTRAINT write_lock_lost CHECK (held = 1))`],
	// Tags (tags.ts): each user's own names, linked many-to-many to artifacts. Names are unique per user ignoring
	// case. Deleting an artifact or a tag removes its links; deleting the user removes their tags.
	[
		`CREATE TABLE IF NOT EXISTS tags (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			name TEXT NOT NULL,
			created_at INTEGER NOT NULL
		)`,
		`CREATE UNIQUE INDEX IF NOT EXISTS tags_user_name ON tags(user_id, name COLLATE NOCASE)`,
		`CREATE TABLE IF NOT EXISTS artifact_tags (
			artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
			tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
			PRIMARY KEY (artifact_id, tag_id)
		)`,
		`CREATE INDEX IF NOT EXISTS artifact_tags_tag ON artifact_tags(tag_id)`,
		// Always empty, like storage_guard: a tag write inserts a row here to check the tag limits inside its own
		// transaction. The constraint names are how tagLimitError tells the two limits apart.
		`CREATE TABLE IF NOT EXISTS tag_guard (
			account_ok INTEGER NOT NULL CONSTRAINT tags_per_account CHECK (account_ok = 1),
			artifact_ok INTEGER NOT NULL CONSTRAINT tags_per_artifact CHECK (artifact_ok = 1)
		)`,
	],
];

let ready: Promise<void> | undefined;

export function ensureSchema(db: D1Database): Promise<void> {
	ready ??= migrate(db).catch((err) => {
		ready = undefined;
		throw err;
	});
	return ready;
}

async function migrate(db: D1Database) {
	// One batch, so an up-to-date database costs a new isolate a single round trip.
	const [, version] = await db.batch<{ v: number | null }>([
		db.prepare(`CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)`),
		db.prepare(`SELECT MAX(version) AS v FROM schema_version`),
	]);
	const current = version.results[0]?.v ?? 0;
	for (let i = current; i < MIGRATIONS.length; i++) {
		await db.batch([
			...MIGRATIONS[i].map((sql) => db.prepare(sql)),
			db.prepare(`INSERT INTO schema_version (version) VALUES (?)`).bind(i + 1),
		]);
	}
}

export async function getMeta(db: D1Database, key: string): Promise<string | null> {
	const row = await db.prepare(`SELECT value FROM meta WHERE key = ?`).bind(key).first<{ value: string }>();
	return row?.value ?? null;
}

export async function setMeta(db: D1Database, key: string, value: string): Promise<void> {
	await db
		.prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
		.bind(key, value)
		.run();
}
