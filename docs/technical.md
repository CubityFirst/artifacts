# Technical details

## How it fits together

Artifacts runs as one Cloudflare Worker: D1 holds the metadata, R2 holds the file bytes.

| Origin | Serves |
| --- | --- |
| `APP_ORIGIN` (`artifacts.cubityfir.st`, dev `http://localhost:5180`) | Dashboard SPA, `/api/*`, `/auth/*` (OIDC), `/mcp` |
| `CONTENT_ORIGIN` (`artifacts-content.cubityfir.st`, dev `http://127.0.0.1:5180`) | The artifacts themselves |

Artifacts are untrusted HTML/JS, so they live on a separate origin that never sets cookies. Access works like this:

- **Private:** only the owner can open it, through short-lived signed preview URLs (`/t/<token>/…`) that the dashboard issues.
- **Anyone with link:** `/<slug>/…` is public. The slug is a random 12-character string.
- **Link + password:** the visitor enters the password, then gets a 12-hour signed `/t/<token>/` link.
- **Revoking access:** regenerating the link, or changing visibility or the password, bumps a share epoch. That invalidates every outstanding token. An optional expiry turns off public access after a set time.

Every change creates a new version. Files are content-addressed per artifact in R2, so versions share unchanged files. Markdown, code and data get rendered viewers, media gets players, and video/audio support HTTP range requests. Text files over 1 MB show a "too large to preview" page with Raw and Download links instead, Markdown over 256 KB shows as source, and `edit_artifact_file` works on text files up to 5 MB, so neither has to load a 50 MB file into the Worker's 128 MB of memory. Both limits are checked against the stored size before the file is read.

Any file downloads on its own with `?download=1`. The whole artifact downloads as a .zip from its root with `?zip=1` (`/<slug>/?zip=1` or `/t/<token>/?zip=1`), behind the same access checks as its pages; a token pinned to an old version gives that version, and on a password-protected link the password form comes first. The zip is streamed from R2 one file at a time (`src/server/zip.ts`), so it never has to fit in the Worker's memory. The dashboard's **Download (.zip)** button and the text viewers' **Download all (.zip)** link use it.

Deleting (from the dashboard or MCP) moves an artifact to **Trash**. Its links stop working at once, and it's hidden everywhere else. From Trash you can restore it, which brings it back private, or delete it forever. The hourly cron deletes anything that has been in trash for 30 days.

An agent can undo its own delete over MCP: `list_artifacts` with `trash: true` lists trashed artifacts (id, title, kind, `deleted_at`, `purge_at`), and `restore_artifact` brings one back. Like a dashboard restore, it comes back private with its old links dead, and the tool result says so, so the agent can tell the user. Listing trash is a flag on `list_artifacts` rather than a tool of its own because every tool's schema is sent to the client in every session.

**Temporary** artifacts (`temporary` on publish, `--temp` in the CLI) are for one-off hand-offs such as a `.zip`: they are shared by link and expire after 7 days unless `expires_in_days` says otherwise. The link stops working the moment it expires (every request checks `expires_at`); the hourly cron then moves the artifact to Trash, where the usual 30 days apply. Removing the expiry, or turning off "Move the artifact to trash when the link expires", keeps it. A temporary artifact restored from Trash after its expiry stays.

Each account has a storage limit (`STORAGE_LIMIT_GB` in `cloudflare.config.ts`, 10 GB by default, `0` for none). It counts every version of every artifact, including the trash: each distinct file once per artifact (`stored_bytes`). The dashboard's sidebar and Settings page show usage from `GET /api/storage` (used, limit, and the live/trash split), with a meter that warns from 80%. An upload that doesn't fit gets a 413 that says how much is used, how much more it needs, and what frees space.

The D1 schema is applied automatically by the Worker on first request (`src/server/db.ts`).

## Sign-in: cubityfir.st (OIDC)

- Authorization Code + PKCE (S256) with `state` and `nonce`, using [`openid-client`](https://github.com/panva/openid-client) configured from the discovery document.
- id_tokens are verified for RS256 signature (JWKS), `iss`, `aud`, `exp` and `nonce` (`enableNonRepudiationChecks`).
- Users are keyed on `sub`. Sessions are our own (7 days) and don't depend on the provider's token lifetime.
- Admin pages are gated on `roles.includes("admin")`.
- Sign-out deletes the session, then redirects to the provider's `end_session_endpoint` with `id_token_hint`.
- Server-side OIDC calls go through the `OIDC` service binding to `cubityfirst-auth`. In local dev (`OIDC_TRANSPORT=public`) they use the public issuer instead.
- An hourly cron deletes local data for identities that `IdentityService.listDeletedUsers` reports.
- The registered client's redirect URIs live in [`oidc-client.json`](../oidc-client.json). After editing them, run `npm run oidc update`; `npm run oidc show` prints the current registration.

## Upload API

The CLI (`bin/artifacts.mjs`) has no dependencies (Node 22+). Folders keep their relative paths; dotfiles and `node_modules` are skipped. Run `node bin/artifacts.mjs help` for all options.

The endpoints are plain multipart/form-data, so `curl` works too. Authenticate with `Authorization: Bearer art_…`. Each `file` part's filename is its path in the artifact:

| Endpoint | Fields |
| --- | --- |
| `POST /v1/artifacts` | `file` (repeatable), `title`, `description`, `entry`, `visibility`, `password`, `model`, `message`, `expires_in_days`, `temporary` |
| `POST /v1/artifacts/:id` | `file`, `delete` (repeatable), `replace_all`, `title`, `description`, `entry`, `model`, `message` |
| `GET /v1/me` | Checks a token |

One request can be at most 100 MB (Cloudflare's request limit on Free/Pro plans); the per-file and per-artifact limits match MCP's (50 MB / 200 MB).

## Local secrets

`.dev.vars` (gitignored) holds `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `SESSION_SECRET`, and the client's `OIDC_REGISTRATION_ACCESS_TOKEN` / `OIDC_REGISTRATION_CLIENT_URI`. The registration token is the only way to change the OIDC client, so back it up somewhere safe.

`ARTIFACTS_TOKEN=art_… node scripts/mcp-smoke.mjs` runs end-to-end MCP and content checks against a running instance.
