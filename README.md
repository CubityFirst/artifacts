<img src="assets/icon.svg" width="64" height="64" alt="">

# Artifacts

A self-hosted home for AI-made artifacts: web pages, documents, images, video, audio, PDFs, data and code. Any MCP-capable assistant (Claude Code, Codex, Gemini CLI, Cursor, VS Code, …) can publish here, and a dashboard lets you browse, preview, version, share, password-protect and delete everything in one place.

Runs as one Cloudflare Worker (D1 + R2). Artifacts are served from a separate, cookie-less origin. See [docs/technical.md](docs/technical.md) for the architecture, sharing model, sign-in and upload API.

## Connecting an assistant

Create an access token on the dashboard's **Connect & settings** page; it has copy-paste setup for each client. The MCP tools are `publish_artifact`, `update_artifact`, `edit_artifact_file`, `get_artifact`, `list_artifacts`, `set_artifact_sharing`, `delete_artifact` and `restore_artifact`.

For files already on disk (large or binary), skip MCP and upload with the CLI using the same token:

```sh
node bin/artifacts.mjs login < token.txt                     # or set ARTIFACTS_TOKEN
node bin/artifacts.mjs upload ./site -t "Benchmarks" --link  # prints the link
node bin/artifacts.mjs upload chart.png --to <id> -m "New chart"   # new version
node bin/artifacts.mjs upload build.zip --temp               # shared link; moves to trash after 7 days
node bin/artifacts.mjs upload ./site --tag acme-site         # group by project; repeat --tag for more
```

## Development

```sh
npm install
npm run dev        # dashboard http://localhost:5180, content http://127.0.0.1:5180
npm run typecheck
npm test
```

Local secrets go in `.dev.vars` (see [docs/technical.md](docs/technical.md#local-secrets)).

## Deploying

```sh
npx cf workers secrets update   # OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, SESSION_SECRET (copy from .dev.vars)
npm run deploy                  # provisions D1/R2 and attaches the custom domains
```
