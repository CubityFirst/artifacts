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

`/mcp` is stateless: every `POST` gets a finished JSON answer, and there is nothing to push in between. So `GET /mcp`, which asks for an event stream, answers `405 Method Not Allowed` (after the token check), as the MCP spec allows; clients carry on without the stream.

It speaks two generations of MCP (`src/server/mcp.ts`). Clients on protocol 2026-07-28 connect with `server/discover` and `tools/list`; older ones do the `initialize` handshake first. Both get the same tools from the same code, as plain JSON.

**Temporary** artifacts (`temporary` on publish, `--temp` in the CLI) are for one-off hand-offs such as a `.zip`: they are shared by link and expire after 7 days unless `expires_in_days` says otherwise. The link stops working the moment it expires (every request checks `expires_at`); the hourly cron then moves the artifact to Trash, where the usual 30 days apply. Removing the expiry, or turning off "Move the artifact to trash when the link expires", keeps it. A temporary artifact restored from Trash after its expiry stays.

**Tags** group artifacts by project. They are labels rather than folders: an artifact can have several, and an agent can set them when it publishes without looking anything up first. `publish_artifact` and `update_artifact` take `tags` (on update the list replaces the old one; `[]` clears it), `list_artifacts` filters by `tag`, and every artifact comes back with its `tags`. Each account has its own tags (`tags`, linked through `artifact_tags`; both cascade when an artifact or the user is deleted). Names match ignoring case (ASCII) after Unicode NFC, so `Acme` and `acme` are one tag, spelled the way it was first created. Limits: 40 characters per name (no commas), 20 tags per artifact, 500 per account. They are checked inside the same D1 transaction as the write, through `tag_guard`, the way `storage_guard` checks the storage limit. A tag exists only while some artifact uses it. Trashed artifacts keep their tags, so a restore brings them back, but they don't count in the sidebar. In the dashboard, the sidebar filters by tag and renames or deletes tags (renaming to an existing name merges the two). The Details panel edits one artifact's tags, and the gallery's selection bar adds or removes tags on many at once. Changing only tags doesn't create a version or move an artifact up in "Recently updated".

Each account has a storage limit (`STORAGE_LIMIT_GB` in `cloudflare.config.ts`, 10 GB by default, `0` for none). It counts every version of every artifact, including the trash: each distinct file once per artifact (`stored_bytes`). The dashboard's sidebar and Settings page show usage from `GET /api/storage` (used, limit, and the live/trash split), with a meter that warns from 80%. An upload that doesn't fit gets a 413 that says how much is used, how much more it needs, and what frees space.

**Comparing versions** (`/a/:id/compare` in the dashboard) shows two versions with a swipe divider or side by side, plus a list of added, removed and changed files (by sha256) and a line diff of changed text files. The diff runs in the browser (`src/client/diff.ts`, Myers) and is capped: the API won't send a file over 1 MB for diffing, and very different or very long files fall back to a coarser view. The two previews are cross-origin frames, so the dashboard can't read or set their scroll position. Instead, their signed links carry a compare flag, and the content origin appends a small script to web pages and viewers opened that way; the script reports scrolling to the dashboard over `postMessage` and follows the other side's. PDFs, raw media, pages whose own CSP blocks inline scripts, and scrolling inside an element aren't synced; the dashboard says when a side can't be.

The D1 schema is applied automatically by the Worker on first request (`src/server/db.ts`).

## Gallery thumbnails

The gallery shows each artifact as a static picture instead of a live preview, so the dashboard no longer runs up to 50 untrusted pages at once. The code is in `src/server/thumbnails.ts`.

**What gets a picture.** HTML, Markdown, code, text, data and PDF artifacts get a screenshot. Images show their own file and videos their first frame, as before. Audio and other files show their kind icon.

**How it's captured.** [Browser Rendering](https://developers.cloudflare.com/browser-rendering/) (the `BROWSER` binding) opens the artifact through a 5-minute signed preview URL for that exact version and returns a 640×400 WebP: the top of the page, laid out 1280×800 wide. Browser Rendering is told not to cache it, since the URL can open a private artifact. Headless Chrome can't show a PDF, so for PDFs it opens `?thumbnail=pdf` on the same signed URL instead. The content origin answers with a small page that draws page 1 with pdf.js. That page has to run on a real origin, because pdf.js's worker won't start on `about:blank`. pdf.js comes from jsDelivr, pinned to a version and checked against its sha384 hash before it runs.

Capture happens in the background (`ctx.waitUntil`), never in the request that publishes:

- when an artifact is published or gets a new version (MCP, the upload API, restoring a version from the dashboard);
- when the gallery lists an artifact that has no picture yet (up to 3 per page load);
- from the hourly cron, up to 20 per run, newest first. This also backfills artifacts that predate thumbnails.

A lease column (`thumb_lease`, 3 minutes from when the capture starts) keeps two captures off the same artifact. A capture gives up after 90 seconds, well inside its lease. Captures started by a request share a 25-second budget, because `waitUntil` work only gets about 30 seconds after the response; one that runs out is put back for the cron without counting as a failure. Only the capture that holds the lease may store or remove a picture. A picture is only kept if, when it finishes, the artifact still has the same version and share epoch and isn't in trash; otherwise it may show an older page or the "link expired" page, so it's thrown away and the current version is captured once more. The capture of a new version published meanwhile found the artifact held, so it did nothing. A version that fails 3 times, an hour apart, is left with its kind icon until the next version. If Browser Rendering is busy or out of quota (HTTP 429 or 503), the batch stops, nothing counts as a failure, and that artifact is left alone for 15 minutes.

**Who can see it.** Pictures are served from the dashboard origin at `/api/artifacts/:id/thumbnail`, behind the owner's session, like the rest of the API. They're never on the content origin and have no public or signed URL, so a private artifact's picture can't leak. The content origin is same-site, so the session cookie is sent with an `<img>` there; `Cross-Origin-Resource-Policy: same-origin` keeps artifact pages from embedding the pictures or probing for them. They're cached as `private, no-cache` with an ETag, so the browser checks with the server each time (a cheap 304) and a private picture doesn't outlive sign-out in the browser cache. `?v=<version>` makes the URL change with each new version's picture. The dashboard CSP already allows `img-src 'self'`, so it didn't need to change.

**When there's no picture.** While a new version is being captured, the previous picture stands in. Once that capture has given up, the card shows the kind icon instead, because the old picture would be misleading. If the picture fails to load, the card shows the kind icon too. The endpoint serves exactly what the gallery would show, so it has nothing for an artifact whose current version is a kind without pictures (an image, say); that old file stays in R2 until the next picture replaces it or the artifact is deleted.

**Storage layout.** Each artifact has at most one picture, at `a/<id>/thumb/<version>-<capture>.webp` (recorded in `thumb_key`), for its current version; a new one replaces the old. Each capture writes its own key, so a late or superseded capture can only remove its own object, never another capture's picture. Because it's under the artifact's `a/<id>/` prefix, every delete path that removes the prefix also removes the picture: trash purge, "Delete forever", user deletion and a failed publish. User deletion first moves the user's artifacts to trash and revokes their links, so no capture can store a picture into a folder that has already been swept. File blobs are `a/<id>/<sha256>` and are only ever deleted by their hash (`discardBlobs`), and `knownBlobs` reads D1, not R2, so the `thumb/` folder doesn't confuse blob bookkeeping. **Any future code that lists `a/<id>/` to find unreferenced blobs must skip `thumb/`.** Old versions never have a picture, so deleting a version can't strand one.

**Storage limit.** Pictures don't count toward the per-account storage limit (`stored_bytes`). They're small (typically 20–100 KB, capped at 2 MB), the service makes them rather than the user, and they're written in the background, where a quota failure would have nobody to report to. In the worst case they add about 2 MB per artifact on top of the limit.

**Cost.** Browser Rendering works on the Workers Free and Paid plans. Screenshots are billed by browser time only. The Free plan includes 10 minutes a day; when that runs out, captures get a 429 and wait for the next cron run. The Paid plan includes 10 hours a month, then $0.09 per hour. At a few seconds per screenshot, that's thousands of pictures a month before any charge. Set `THUMBNAILS` to `"off"` in `cloudflare.config.ts` to stop capturing; the gallery then falls back to live previews.

**Local dev.** `THUMBNAILS` is `"off"` in development, because a remote browser can't reach the dev content origin (`http://127.0.0.1:5180`) and screenshots cost browser time. With it off, the gallery shows live sandboxed previews, as it did before thumbnails. Tests also run with it off and pass in their own capture function.

## Old versions and storage

Each artifact stores a file once, at `a/<artifactId>/<sha256>`, however many versions use it. The per-account limit (`STORAGE_LIMIT_GB`) adds up every artifact's `stored_bytes`: each distinct file across all of its versions, trash included. So old versions take up space until they're deleted.

On an artifact's **Versions** tab you can delete one old version, or keep only the latest N. The current version can't be deleted. Deleted versions don't go to Trash. Before you confirm, the dialog shows how much space the delete frees: the files that no remaining version uses.

| Endpoint (dashboard session) | Does |
| --- | --- |
| `GET /api/artifacts/:id/versions/delete-estimate?version=N` or `?keep=N` | Returns `{ versions, freed_bytes }`. Changes nothing. |
| `DELETE /api/artifacts/:id/versions/:version` | Deletes one old version |
| `POST /api/artifacts/:id/versions/prune` `{ keep, expect }` | Deletes all but the newest `keep` versions. `expect` (required) is the list from the estimate the user confirmed: if a new version has landed since, "keep N" covers other versions, so the request gets a 409 instead. |

`pruneVersions` in `src/server/artifacts.ts` works like this:

- It holds the artifact's write lock (`withWriteLock`), the same lock uploads and edits hold. An upload doesn't rewrite a blob the artifact already has, so without the lock it could commit a version that points at a blob the delete is removing. Restoring a version takes the lock too, because it reuses that version's blobs.
- The lock is a lease that expires after 15 minutes, so a slow request can lose it to another. Every D1 transaction that commits a version or deletes versions starts with a fence (`WriteLock.fence`), an insert into the always-empty `write_lock_guard` table. Its `write_lock_lost` CHECK fails the whole transaction (a 409) unless the request still holds the lock. Blob deletes check first that the lock has at least a minute left.
- One D1 transaction deletes the version and file rows and recomputes `stored_bytes` (`RECOMPUTE_STORED_BYTES`, the migration backfill for a single artifact). Only after that commits does it delete from R2 the blobs no remaining version refers to, checking the references again first. If the lock is lost or nearly expired by then, it leaves the blobs where they are: they waste space but break nothing.
- A preview link to a deleted version (`/t/<token>/` with `v=N`) returns 404, for its entry and every other path. Restoring a deleted version also returns 404. A dashboard URL with `?v=N` for a deleted version shows the current version.

MCP has no tool for this. `tools/list` goes into every client's context on every session. Pruning is occasional housekeeping, and since deleted versions can't be restored, it's better done by a person looking at the confirmation.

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
| `POST /v1/artifacts` | `file` (repeatable), `title`, `description`, `entry`, `visibility`, `password`, `model`, `message`, `expires_in_days`, `temporary`, `tag` (repeatable or comma-separated) |
| `POST /v1/artifacts/:id` | `file`, `delete` (repeatable), `replace_all`, `title`, `description`, `entry`, `model`, `message`, `tag` (replaces the tags; one empty `tag` clears them) |
| `GET /v1/me` | Checks a token |

`password` needs `visibility` set to `password`, and can't be blank.

One request can be at most 100 MB (Cloudflare's request limit on Free/Pro plans); the per-file and per-artifact limits match MCP's (50 MB / 200 MB).

## Local secrets

`.dev.vars` (gitignored) holds `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `SESSION_SECRET`, and the client's `OIDC_REGISTRATION_ACCESS_TOKEN` / `OIDC_REGISTRATION_CLIENT_URI`. The registration token is the only way to change the OIDC client, so back it up somewhere safe.

`ARTIFACTS_TOKEN=art_… node scripts/mcp-smoke.mjs` runs end-to-end MCP and content checks against a running instance.

## Tests and CI

`npm test` runs the Worker tests inside a local workerd with test secrets and a stub for the identity provider's Worker (`vite.config.ts`), so it needs no Cloudflare account or network. The CLI's tests (`test/cli.test.mjs`) run first, in plain Node. `npm run typecheck` generates `.cloudflare/types` offline with `cf workers types` first.

GitHub Actions ([`.github/workflows/ci.yml`](../.github/workflows/ci.yml)) runs `npm ci`, `npm run typecheck` and `npm test` on every pull request and on pushes to `main`. It needs no secrets.
