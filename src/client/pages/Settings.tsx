import { useEffect, useState } from "react";
import { api, formatDate, formatStorage, timeAgo, type Token } from "../api.ts";
import { useMe, useStorage } from "../App.tsx";
import { Avatar, ConfirmDialog, CopyButton, Icon, StorageMeter, storageLevel, useToast } from "../components.tsx";
import { Link } from "../router.tsx";

export function SettingsPage() {
	const [fresh, setFresh] = useState<string | null>(null);
	return (
		<div className="page page-narrow">
			<header className="page-head">
				<div>
					<h1>Connect &amp; settings</h1>
					<p className="muted">Give your AI assistants a token, then they can publish here over MCP.</p>
				</div>
			</header>
			{/* First, so the sidebar's storage link lands on it without scrolling past sections that load late. */}
			<Storage />
			<Tokens onCreated={setFresh} />
			<Connect token={fresh} />
			<UploadApi token={fresh} />
			<Account />
		</div>
	);
}

/** How long a new token works, in days. A leaked token that expires is a smaller problem than one that doesn't. */
const TOKEN_EXPIRY_OPTIONS = [
	["30", "Expires in 30 days"],
	["90", "Expires in 90 days"],
	["365", "Expires in 1 year"],
	["never", "Never expires"],
] as const;

function tokenExpiryLabel(t: Token): string {
	if (t.expires_at === null) return "never expires";
	if (t.expires_at <= Date.now()) return `expired ${formatDate(t.expires_at)}`;
	return `expires ${formatDate(t.expires_at)}`;
}

function Tokens({ onCreated }: { onCreated: (token: string) => void }) {
	const toast = useToast();
	const [items, setItems] = useState<Token[] | null>(null);
	const [name, setName] = useState("");
	const [expiry, setExpiry] = useState("90");
	const [created, setCreated] = useState<string | null>(null);
	const [revoke, setRevoke] = useState<Token | null>(null);

	const load = () =>
		api
			.tokens()
			.then((r) => setItems(r.items))
			.catch(() => setItems([]));
	useEffect(() => {
		void load();
	}, []);

	return (
		<section className="section">
			<div className="section-head">
				<h2>Access tokens</h2>
				<p className="muted">
					One per assistant or machine, so you can see what published what and revoke them separately.
				</p>
			</div>
			<form
				className="row token-form"
				onSubmit={async (e) => {
					e.preventDefault();
					try {
						const res = await api.createToken(name || "Untitled token", expiry === "never" ? null : Number(expiry));
						setCreated(res.token);
						onCreated(res.token);
						setName("");
						void load();
					} catch (err) {
						toast(err instanceof Error ? err.message : "Couldn't create token", "error");
					}
				}}
			>
				<input
					className="input grow"
					placeholder='Name, e.g. "Claude Code – laptop"'
					value={name}
					onChange={(e) => setName(e.target.value)}
					aria-label="Token name"
					maxLength={80}
				/>
				<select className="select" value={expiry} onChange={(e) => setExpiry(e.target.value)} aria-label="Token expiry">
					{TOKEN_EXPIRY_OPTIONS.map(([value, label]) => (
						<option key={value} value={value}>
							{label}
						</option>
					))}
				</select>
				<button type="submit" className="btn btn-primary">
					<Icon name="plus" size={16} /> Create token
				</button>
			</form>

			{created ? (
				<div className="token-reveal" role="status">
					<div className="token-reveal-head">
						<Icon name="key" size={16} />
						<strong>Token created. Copy it now.</strong>
					</div>
					<p>
						It's shown only once and works like a password. The setup snippets below already include it until you leave this
						page.
					</p>
					<div className="row">
						<code className="token-value">{created}</code>
						<CopyButton value={created} className="btn btn-primary" />
					</div>
					<div className="token-reveal-foot">
						<button type="button" className="btn btn-sm" onClick={() => setCreated(null)}>
							I've saved it
						</button>
					</div>
				</div>
			) : null}

			{items && items.length > 0 ? (
				<ul className="token-list">
					{items.map((t) => (
						<li key={t.id}>
							<Icon name="key" size={16} />
							<div className="grow">
								<strong>{t.name}</strong>
								<span className="muted">
									<code>{t.prefix}…</code> · created {timeAgo(t.created_at)} ·{" "}
									{t.last_used_at ? `last used ${timeAgo(t.last_used_at)}` : "never used"} · {tokenExpiryLabel(t)}
								</span>
							</div>
							<button type="button" className="btn btn-sm btn-danger-ghost" onClick={() => setRevoke(t)}>
								Revoke
							</button>
						</li>
					))}
				</ul>
			) : items ? (
				<p className="muted">No tokens yet.</p>
			) : null}

			<ConfirmDialog
				open={!!revoke}
				title={`Revoke "${revoke?.name}"?`}
				body={
					<>
						Anything using <code>{revoke?.prefix}…</code> loses access immediately
						{revoke?.last_used_at ? ` (last used ${timeAgo(revoke.last_used_at)})` : " (never used)"}. Artifacts it
						published stay.
					</>
				}
				confirmLabel="Revoke token"
				destructive
				onClose={() => setRevoke(null)}
				onConfirm={async () => {
					if (!revoke) return;
					await api.revokeToken(revoke.id);
					setRevoke(null);
					toast("Token revoked");
					void load();
				}}
			/>
		</section>
	);
}

function Connect({ token }: { token: string | null }) {
	const me = useMe();
	const url = me.config.mcp_url;
	const t = token ?? "<YOUR_TOKEN>";
	const clients: { id: string; name: string; where: string; code: string; then?: { where: string; code: string } }[] = [
		{
			id: "claude",
			name: "Claude Code",
			where: "Run in a terminal",
			code: `claude mcp add --transport http --scope user artifacts ${url} \\\n  --header "Authorization: Bearer ${t}"`,
		},
		{
			id: "codex",
			name: "Codex",
			where: "1. Add to ~/.codex/config.toml",
			code: `[mcp_servers.artifacts]\nurl = "${url}"\nbearer_token_env_var = "ARTIFACTS_TOKEN"`,
			then: { where: "2. Add to your shell profile (~/.zshrc, ~/.bashrc)", code: `export ARTIFACTS_TOKEN=${t}` },
		},
		{
			id: "gemini",
			name: "Gemini CLI",
			where: "~/.gemini/settings.json",
			code: JSON.stringify(
				{ mcpServers: { artifacts: { httpUrl: url, headers: { Authorization: `Bearer ${t}` } } } },
				null,
				2,
			),
		},
		{
			id: "cursor",
			name: "Cursor",
			where: "~/.cursor/mcp.json",
			code: JSON.stringify({ mcpServers: { artifacts: { url, headers: { Authorization: `Bearer ${t}` } } } }, null, 2),
		},
		{
			id: "vscode",
			name: "VS Code",
			where: ".vscode/mcp.json",
			code: JSON.stringify(
				{ servers: { artifacts: { type: "http", url, headers: { Authorization: `Bearer ${t}` } } } },
				null,
				2,
			),
		},
		{
			id: "other",
			name: "Other",
			where: "Any MCP client with Streamable HTTP and custom headers",
			code: `URL:    ${url}\nHeader: Authorization: Bearer ${t}`,
		},
	];
	const [active, setActive] = useState(clients[0]!.id);
	const client = clients.find((c) => c.id === active)!;

	return (
		<section className="section">
			<div className="section-head">
				<h2>Connect an assistant</h2>
				<p className="muted">
					The MCP server gives assistants tools to publish, update, edit, list, share and delete your artifacts.
				</p>
			</div>
			<div className="row mcp-url">
				<span className="muted">MCP URL</span>
				<code className="grow">{url}</code>
				<CopyButton value={url} iconOnly label="Copy MCP URL" className="icon-btn" />
			</div>
			<div className="tabs tabs-inline tabs-wrap" role="tablist" aria-label="Client">
				{clients.map((c) => (
					<button key={c.id} type="button" role="tab" aria-selected={c.id === active} onClick={() => setActive(c.id)}>
						{c.name}
					</button>
				))}
			</div>
			<div className="snippet" role="tabpanel">
				<div className="snippet-head">
					<span className="muted">{client.where}</span>
					<CopyButton value={client.code} className="btn btn-sm" />
				</div>
				<pre>
					<code>{client.code}</code>
				</pre>
			</div>
			{client.then ? (
				<div className="snippet">
					<div className="snippet-head">
						<span className="muted">{client.then.where}</span>
						<CopyButton value={client.then.code} className="btn btn-sm" />
					</div>
					<pre>
						<code>{client.then.code}</code>
					</pre>
				</div>
			) : null}
			<p className="muted small">
				Then try: <em>“Publish an interactive chart of this data as an artifact and share it by link.”</em>
			</p>
		</section>
	);
}

/** Direct uploads: scripts and CI send files over HTTP, so large files never pass through a model. */
function UploadApi({ token }: { token: string | null }) {
	const me = useMe();
	const t = token ?? "<YOUR_TOKEN>";
	const curl =
		`curl ${me.config.app_origin}/v1/artifacts \\\n  -H "Authorization: Bearer ${t}" \\\n` +
		`  -F title="My site" -F visibility=link \\\n  -F "file=@index.html" -F "file=@js/app.js;filename=js/app.js"`;
	const cli = `node bin/artifacts.mjs login            # paste the token once\nnode bin/artifacts.mjs upload ./site --link`;
	return (
		<section className="section">
			<div className="section-head">
				<h2>Upload from scripts and CI</h2>
				<p className="muted">
					Send local files straight to Artifacts over HTTP, without passing them through a model. Each file part's filename is
					its path inside the artifact.
				</p>
			</div>
			{[
				["HTTP (multipart)", curl],
				["CLI (bin/artifacts.mjs in this repo, Node 22+)", cli],
			].map(([where, code]) => (
				<div className="snippet" key={where}>
					<div className="snippet-head">
						<span className="muted">{where}</span>
						<CopyButton value={code!} className="btn btn-sm" />
					</div>
					<pre>
						<code>{code}</code>
					</pre>
				</div>
			))}
		</section>
	);
}

function Storage() {
	const { usage, failed, refresh } = useStorage();
	const limit = usage?.limit_bytes ?? null;
	const level = usage ? storageLevel(usage) : null;
	return (
		<section className="section" id="storage" aria-labelledby="storage-title">
			<div className="section-head">
				<h2 id="storage-title">Storage</h2>
				<p className="muted">
					{limit === null
						? "Every version of every artifact counts, including the ones in trash."
						: `Each account can store ${formatStorage(limit)}. Every version of every artifact counts, including the ones in trash, and uploads that don't fit are refused.`}
				</p>
			</div>
			{!usage && failed ? (
				<div className="row" role="alert">
					<span className="muted">Couldn't load your storage use.</span>
					<button type="button" className="btn btn-sm" onClick={refresh}>
						Try again
					</button>
				</div>
			) : !usage ? (
				<p className="muted" aria-busy="true">
					Loading…
				</p>
			) : (
				<div className={`storage-panel storage-${level === "over" ? "full" : (level ?? "ok")}`}>
					<p className="storage-total">
						<strong>{formatStorage(usage.used_bytes)}</strong>
						{limit === null ? " used" : ` of ${formatStorage(limit)} used`}
						<span className="muted">, including old versions and trash</span>
					</p>
					{limit === null ? null : <StorageMeter usage={usage} limit={limit} />}
					<ul className="storage-legend">
						<li>
							{limit === null ? null : <span className="storage-swatch storage-swatch-live" aria-hidden="true" />}
							Artifacts, with all their versions <strong>{formatStorage(usage.live_bytes)}</strong>
						</li>
						<li>
							{limit === null ? null : <span className="storage-swatch storage-swatch-trash" aria-hidden="true" />}
							Trash <strong>{formatStorage(usage.trash_bytes)}</strong>
						</li>
					</ul>
					{level === "warn" || level === "full" || level === "over" ? (
						<p className={`note note-warn${level === "warn" ? "" : " note-danger"}`} role="status">
							{level === "over"
								? "Storage is full, so uploads with new files are refused. "
								: level === "full"
									? "Storage is almost full, so new uploads may not fit. "
									: "Storage is filling up. "}
							{usage.trash_bytes > 0
								? `Emptying the trash frees ${formatStorage(usage.trash_bytes)}. Deleted artifacts keep counting until they're deleted for good.`
								: "Deleted artifacts keep counting until they're deleted for good, so delete what you no longer need, then empty the trash."}
						</p>
					) : null}
					{usage.trash_bytes > 0 ? (
						<div>
							<Link href="/trash" className="btn btn-sm">
								<Icon name="trash" size={16} /> Review trash
							</Link>
						</div>
					) : null}
				</div>
			)}
		</section>
	);
}

function Account() {
	const me = useMe();
	const u = me.user;
	const claims = me.session.id_token_claims;
	const claimRows = Object.entries(claims).map(([k, v]) => {
		let shown = typeof v === "string" ? v : JSON.stringify(v);
		if (["exp", "iat", "auth_time"].includes(k) && typeof v === "number") shown = `${v}  (${formatDate(v * 1000)})`;
		return [k, shown] as const;
	});
	return (
		<section className="section">
			<div className="section-head">
				<h2>Account</h2>
			</div>
			<div className="profile">
				<Avatar name={u.name || u.email || "?"} src={u.picture} size={56} />
				<div>
					<strong>{u.name || u.email || "Your account"}</strong>
					<span className="muted">
						{u.email}
						{u.email ? (u.email_verified ? " · verified" : " · unverified") : ""}
					</span>
					<span className="role-list">
						{u.roles.map((r) => (
							<span key={r} className={`pill${r === "admin" ? " pill-accent" : ""}`}>
								{r}
							</span>
						))}
					</span>
				</div>
				<span className="grow" />
				<button
					type="button"
					className="btn"
					onClick={async () => {
						window.location.href = await api.logout();
					}}
				>
					<Icon name="logout" size={16} /> Sign out
				</button>
			</div>
			<details className="claims">
				<summary>
					<Icon name="shield" size={16} /> Verified sign-in claims
				</summary>
				<p className="muted small">
					From the id_token issued by cubityfir.st at sign-in on {formatDate(me.session.created_at)}. Its RS256 signature was
					checked against the provider's JWKS, along with iss, aud, exp and nonce. This session lasts until{" "}
					{formatDate(me.session.expires_at)}.
				</p>
				<dl className="meta-list">
					{claimRows.map(([k, v]) => (
						<div key={k}>
							<dt>
								<code>{k}</code>
							</dt>
							<dd>
								<code>{v}</code>
							</dd>
						</div>
					))}
				</dl>
			</details>
		</section>
	);
}
