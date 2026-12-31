import { useCallback, useEffect, useRef, useState } from "react";
import {
	ApiError,
	api,
	type ArtifactDetail,
	formatBytes,
	formatDate,
	KIND_LABEL,
	type PruneResult,
	type PruneTarget,
	notifyTagsChanged,
	onTagsChanged,
	sourceLabel,
	tagKey,
	timeAgo,
	type Visibility,
} from "../api.ts";
import { useStorage } from "../App.tsx";
import { ConfirmDialog, CopyButton, Icon, kindIcon, useToast } from "../components.tsx";
import { viewedVersion } from "../pageData.ts";
import { Link, navigate, useLocation } from "../router.tsx";
import { TagInput, useTags } from "../tags.tsx";
import { VisibilityBadge } from "./Gallery.tsx";

type Tab = "share" | "details" | "versions" | "files";
type Device = "desktop" | "tablet" | "phone";

export function DetailPage({ id }: { id: string }) {
	const { search } = useLocation();
	const versionParam = viewedVersion(search);
	const [art, setArt] = useState<ArtifactDetail | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [device, setDevice] = useState<Device>("desktop");
	const [confirmDelete, setConfirmDelete] = useState(false);
	const [frameKey, setFrameKey] = useState(0);
	const [restoring, setRestoring] = useState<number | null>(null);
	const [pruning, setPruning] = useState<PruneTarget | null>(null);
	const frameWrap = useRef<HTMLDivElement>(null);
	const toast = useToast();
	const panel = usePanel();
	const { refresh: refreshStorage } = useStorage();

	// Only the most recently started fetch may update the page, so a slow, older response can't overwrite a newer one.
	const fetchSeq = useRef(0);
	const reload = useCallback(async () => {
		const n = ++fetchSeq.current;
		try {
			const next = await api.get(id, versionParam);
			if (n !== fetchSeq.current) return;
			setArt(next);
			setError(null);
		} catch (err) {
			if (n !== fetchSeq.current) return;
			if (err instanceof ApiError && err.status === 404) setError("Artifact not found");
			else setError(err instanceof Error ? err.message : String(err));
		}
	}, [id, versionParam]);

	// Set when a restore has already loaded what the URL is about to ask for, so the effect skips that one load.
	const loaded = useRef(false);
	useEffect(() => {
		if (loaded.current) loaded.current = false;
		else void reload();
	}, [reload]);

	// A tag renamed or deleted in the sidebar, or saved below, shows up here without a page load.
	useEffect(() => onTagsChanged(() => void reload()), [reload]);

	// Restoring publishes the old files as a new version, then shows the latest one.
	const restore = async (version: number) => {
		if (restoring !== null) return;
		setRestoring(version);
		try {
			const next = await api.restore(id, version);
			toast(`Restored v${version} as v${next.version}`);
			// Fetch the latest here, not via `reload` (its ?v= may be stale), and stay busy until it lands.
			const n = ++fetchSeq.current;
			const latest = await api.get(id);
			// Read the live URL, not this render's: the user may have moved on while the restore was in flight.
			if (location.pathname !== `/a/${id}`) return;
			if (n === fetchSeq.current) {
				setArt(latest);
				// Dropping ?v= below would load the same data again. Skip that, but clear an error as it would have.
				if (viewedVersion(new URLSearchParams(location.search))) {
					loaded.current = true;
					setError(null);
				}
			}
			if (location.search) navigate(`/a/${id}`, { replace: true });
		} catch (err) {
			toast(err instanceof Error ? err.message : "Couldn't restore this version", "error");
		} finally {
			setRestoring(null);
		}
	};

	const afterPrune = async (res: PruneResult) => {
		setPruning(null);
		const what = res.versions.length === 1 ? `v${res.versions[0]}` : `${res.versions.length} old versions`;
		toast(
			!res.versions.length
				? "Nothing to delete"
				: res.freed_bytes > 0
					? `Deleted ${what}, freeing ${formatBytes(res.freed_bytes)}`
					: `Deleted ${what}. No space freed: other versions use the same files`,
		);
		// Keep the sidebar's storage meter in step with the space just freed.
		if (res.freed_bytes > 0) refreshStorage();
		// Read the live URL, not this render's: the user may have moved on (or changed version) while the delete ran.
		if (location.pathname !== `/a/${id}`) return;
		const shown = viewedVersion(new URLSearchParams(location.search));
		// The version on screen is gone: show the latest. Changing the URL reloads the page's data.
		if (shown && res.versions.includes(shown)) return navigate(`/a/${id}`, { replace: true });
		const n = ++fetchSeq.current;
		try {
			const next = await api.get(id, shown);
			if (location.pathname === `/a/${id}` && n === fetchSeq.current) setArt(next);
		} catch {
			// The delete went through; the page keeps showing the old list until the next reload.
		}
	};

	if (error) {
		return (
			<div className="page">
				<div className="empty" role="alert">
					<Icon name="file" size={28} />
					<h2>{error === "Artifact not found" ? "This artifact isn't here" : "Couldn't open this artifact"}</h2>
					<p>
						{error === "Artifact not found"
							? "It may have been deleted, or the link belongs to a different account."
							: error}
					</p>
					<div className="row">
						<Link href="/" className="btn btn-primary">
							Back to artifacts
						</Link>
						{error === "Artifact not found" ? null : (
							<button type="button" className="btn" onClick={() => void reload()}>
								Try again
							</button>
						)}
					</div>
				</div>
			</div>
		);
	}
	if (!art)
		return (
			<div className="detail" aria-busy="true" aria-label="Loading artifact">
				<header className="detail-bar">
					<span className="icon-btn" />
					<div className="detail-title">
						<div className="sk sk-title" style={{ width: 260, height: 18 }} />
						<div className="sk sk-meta" style={{ width: 180 }} />
					</div>
					<div className="sk" style={{ width: 96, height: 36 }} />
				</header>
				<div className="detail-body">
					<section className="preview">
						<div className="frame-wrap">
							<div className="sk sk-frame" />
						</div>
					</section>
				</div>
			</div>
		);

	// Only while the loaded version is the one in the URL: right after switching versions (or a restore leaving ?v=),
	// the previous data is still on screen, and its Restore button would restore the wrong version.
	const viewingOld = art.viewing_version === versionParam && art.viewing_version !== art.version;
	const openUrl = art.url && !viewingOld ? art.url : art.preview_url;
	const viewedAt = art.versions.find((v) => v.version === art.viewing_version)?.created_at;
	// Opens on the version being looked at, against the one before it.
	const compareHref = art.versions.length > 1 ? `/a/${art.id}/compare?to=${art.viewing_version}` : null;
	const shareState =
		art.visibility === "private" ? "Private" : art.expired ? "Expired" : art.visibility === "password" ? "Password" : "Shared";

	return (
		<div className="detail">
			<header className="detail-bar">
				<Link href="/" className="icon-btn" aria-label="Back to artifacts" title="Back to artifacts">
					<Icon name="back" size={20} />
				</Link>
				<div className="detail-title">
					<TitleEditor art={art} onSaved={reload} />
					<div className="detail-sub">
						<span className="kind-tag">
							<Icon name={kindIcon(art.kind)} size={14} />
							{KIND_LABEL[art.kind]}
						</span>
						<VisibilityBadge artifact={art} />
						<span className="muted" title={`Updated ${formatDate(art.updated_at)}`}>
							v{art.version} · {timeAgo(art.updated_at)}
						</span>
					</div>
				</div>
				<div className="detail-tools">
					<div className="seg" role="group" aria-label="Preview width">
						{(["desktop", "tablet", "phone"] as const).map((d) => (
							<button
								key={d}
								type="button"
								aria-pressed={device === d}
								aria-label={`${d} width`}
								title={`${d[0]!.toUpperCase()}${d.slice(1)} width`}
								onClick={() => setDevice(d)}
							>
								<Icon name={d === "desktop" ? "monitor" : d} size={16} />
							</button>
						))}
					</div>
					<button
						type="button"
						className="icon-btn"
						aria-label="Reload preview"
						title="Reload preview"
						// Refetch first: the preview URL is a capability that expires after 2 hours.
						onClick={() => void reload().then(() => setFrameKey((k) => k + 1))}
					>
						<Icon name="refresh" size={16} />
					</button>
					<button
						type="button"
						className="icon-btn"
						aria-label="Full screen"
						title="Full screen"
						onClick={() => frameWrap.current?.requestFullscreen?.()}
					>
						<Icon name="maximize" size={16} />
					</button>
					{compareHref ? (
						<Link href={compareHref} className="icon-btn" aria-label="Compare versions" title="Compare versions">
							<Icon name="compare" size={16} />
						</Link>
					) : null}
				</div>
				<div className="detail-actions">
					{art.url ? <CopyButton value={art.url} label="Copy link" className="btn copy-link" /> : null}
					{/* A plain link: the content origin answers with an attachment, so the browser downloads it in place. */}
					<a
						className="btn btn-zip"
						href={art.zip_url}
						aria-label={`Download v${art.viewing_version} (.zip)`}
						title={`Download v${art.viewing_version} as a .zip (${art.files.length} ${art.files.length === 1 ? "file" : "files"}, ${formatBytes(art.files.reduce((n, f) => n + f.size, 0))})`}
					>
						<Icon name="download" size={16} />
						<span className="btn-label">Download (.zip)</span>
					</a>
					<a
						className="btn btn-open"
						href={openUrl}
						target="_blank"
						rel="noreferrer"
						aria-label="Open in a new tab"
						title="Open in a new tab"
					>
						<Icon name="external" size={16} />
						<span className="btn-label">Open</span>
					</a>
					<button
						type="button"
						className="btn btn-share"
						aria-controls="detail-panel"
						aria-expanded={panel.tab === "share"}
						title={`Sharing: ${shareState}`}
						onClick={(e) => panel.toggle("share", e.currentTarget)}
					>
						<Icon name={art.visibility === "private" ? "lock" : art.visibility === "password" ? "key" : "globe"} size={16} />
						Share
					</button>
					<button
						type="button"
						className="icon-btn"
						aria-controls="detail-panel"
						aria-expanded={panel.tab !== null}
						aria-label={panel.tab ? "Close panel" : "Details, versions and files"}
						title={panel.tab ? "Close panel (Esc)" : "Details, versions and files"}
						onClick={(e) => panel.toggle(null, e.currentTarget)}
					>
						<Icon name="panel" size={16} />
					</button>
				</div>
			</header>

			{/* Above the preview area, not inside it, so the floating side card never covers its buttons. */}
			{viewingOld ? (
				<div className="banner">
					<Icon name="history" size={16} />
					<span className="banner-text">
						<strong title={viewedAt ? formatDate(viewedAt) : undefined}>
							Viewing v{art.viewing_version} of {art.version}
							{viewedAt ? `, from ${timeAgo(viewedAt)}` : ""}
						</strong>
						<span>Restoring publishes it as v{art.version + 1}. Nothing is deleted.</span>
					</span>
					<span className="grow" />
					<button
						type="button"
						className="btn btn-sm btn-primary"
						disabled={restoring !== null}
						onClick={() => void restore(art.viewing_version)}
					>
						{restoring === art.viewing_version ? "Restoring…" : "Restore this version"}
					</button>
					<Link href={`/a/${art.id}`} className="btn btn-sm">
						Back to latest
					</Link>
				</div>
			) : null}

			<div className="detail-body">
				<section className="preview" aria-label="Preview">
					<div className={`frame-wrap frame-${device}`} ref={frameWrap}>
						<iframe
							key={`${art.preview_url}-${frameKey}`}
							src={art.preview_url}
							title={`Preview of ${art.title}`}
							sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads"
							allow="fullscreen; clipboard-write; autoplay"
						/>
					</div>
				</section>

				{/* Stays mounted while closed, so unsaved sharing edits survive closing and reopening it. */}
				<aside className="panel" id="detail-panel" aria-label="Artifact settings" hidden={panel.tab === null}>
					<div className="panel-head">
						<div className="tabs" role="tablist" aria-label="Artifact settings" onKeyDown={panel.onTabKey}>
							{TABS.map(([t, label]) => (
								<button
									key={t}
									id={`tab-${t}`}
									type="button"
									role="tab"
									aria-selected={panel.shown === t}
									aria-controls="detail-tabpanel"
									tabIndex={panel.shown === t ? 0 : -1}
									onClick={() => panel.select(t)}
								>
									{label}
									{t === "versions" ? <span className="tab-count">{art.versions.length}</span> : null}
									{t === "files" ? <span className="tab-count">{art.file_count}</span> : null}
								</button>
							))}
						</div>
						<button type="button" className="icon-btn" aria-label="Close panel" title="Close (Esc)" onClick={() => panel.close()}>
							<Icon name="close" size={16} />
						</button>
					</div>
					<div className="panel-body" role="tabpanel" id="detail-tabpanel" aria-labelledby={`tab-${panel.shown}`}>
						<div hidden={panel.shown !== "share"}>
							<SharePanel art={art} onSaved={reload} />
						</div>
						{panel.shown === "details" ? (
							<DetailsPanel art={art} onSaved={reload} onDelete={() => setConfirmDelete(true)} />
						) : null}
						{panel.shown === "versions" ? (
							<VersionsPanel
								art={art}
								compareHref={compareHref}
								restoring={restoring}
								onRestore={restore}
								onPrune={setPruning}
							/>
						) : null}
						{panel.shown === "files" ? <FilesPanel art={art} /> : null}
					</div>
				</aside>
			</div>

			<ConfirmDialog
				open={confirmDelete}
				title={`Move "${art.title}" to trash?`}
				body="Its links stop working right away. You can restore it from Trash for 30 days; it comes back private."
				confirmLabel="Move to trash"
				destructive
				onClose={() => setConfirmDelete(false)}
				onConfirm={async () => {
					await api.remove(art.id);
					toast("Moved to trash");
					notifyTagsChanged();
					navigate("/");
				}}
			/>
			<PruneDialog art={art} target={pruning} onClose={() => setPruning(null)} onDone={afterPrune} />
		</div>
	);
}

const TABS: [Tab, string][] = [
	["share", "Share"],
	["details", "Details"],
	["versions", "Versions"],
	["files", "Files"],
];

/**
 * The side card. It starts closed on each visit and opens from the top bar. It floats over the preview without
 * resizing it (so the artifact's own layout doesn't shift underneath you) and doesn't block it. Esc or × closes it
 * and returns focus to the button that opened it.
 */
function usePanel() {
	const [tab, setTab] = useState<Tab | null>(null);
	const [last, setLast] = useState<Tab>("details");
	const opener = useRef<HTMLElement | null>(null);

	const focusTab = (t: Tab) => requestAnimationFrame(() => document.getElementById(`tab-${t}`)?.focus());
	const select = (t: Tab) => {
		setTab(t);
		setLast(t);
	};
	const close = useCallback(() => {
		setTab(null);
		const el = opener.current;
		opener.current = null;
		if (el?.isConnected) el.focus();
	}, []);
	// `want === null` is the panel button: toggle the card, reopening the last tab used.
	const toggle = (want: Tab | null, from: HTMLElement) => {
		if (tab !== null && (want === null || tab === want)) return close();
		const target = want ?? last;
		opener.current = from;
		select(target);
		focusTab(target);
	};
	const onTabKey = (e: React.KeyboardEvent) => {
		const i = TABS.findIndex(([t]) => t === (tab ?? last));
		let next = -1;
		if (e.key === "ArrowRight") next = (i + 1) % TABS.length;
		else if (e.key === "ArrowLeft") next = (i - 1 + TABS.length) % TABS.length;
		else if (e.key === "Home") next = 0;
		else if (e.key === "End") next = TABS.length - 1;
		if (next < 0) return;
		e.preventDefault();
		const t = TABS[next]![0];
		select(t);
		focusTab(t);
	};

	useEffect(() => {
		if (tab === null) return;
		const onKey = (e: KeyboardEvent) => {
			// Confirmation dialogs handle their own Esc; the title field uses Esc to undo an edit.
			if (e.key !== "Escape" || e.defaultPrevented || document.querySelector("dialog[open]")) return;
			if ((e.target as HTMLElement | null)?.classList.contains("title-input")) return;
			close();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [tab, close]);

	return { tab, shown: tab ?? last, select, close, toggle, onTabKey };
}

function TitleEditor({ art, onSaved }: { art: ArtifactDetail; onSaved: () => void }) {
	const [value, setValue] = useState(art.title);
	const toast = useToast();
	useEffect(() => setValue(art.title), [art.title]);
	const save = async () => {
		const next = value.trim();
		if (!next || next === art.title) return setValue(art.title);
		try {
			await api.update(art.id, { title: next });
			toast("Renamed");
			onSaved();
		} catch (err) {
			toast(err instanceof Error ? err.message : "Couldn't rename", "error");
			setValue(art.title);
		}
	};
	return (
		<label className="title-edit" title="Rename">
			<input
				className="title-input"
				value={value}
				aria-label="Title"
				onChange={(e) => setValue(e.target.value)}
				onBlur={save}
				onKeyDown={(e) => {
					if (e.key === "Enter") e.currentTarget.blur();
					if (e.key === "Escape") {
						setValue(art.title);
						requestAnimationFrame(() => (e.target as HTMLInputElement).blur());
					}
				}}
			/>
			<Icon name="pencil" size={14} className="title-edit-icon" />
		</label>
	);
}

const VIS_OPTIONS: { value: Visibility; title: string; body: string; icon: string }[] = [
	{ value: "private", title: "Private", body: "Only you, from this dashboard.", icon: "lock" },
	{ value: "link", title: "Anyone with the link", body: "No sign-in needed to view.", icon: "globe" },
	{ value: "password", title: "Link + password", body: "Visitors enter a password first.", icon: "key" },
];

const EXPIRY_PRESETS: [string, number][] = [
	["Never", 0],
	["1 day", 1],
	["7 days", 7],
	["30 days", 30],
];

function toLocalInput(ms: number) {
	const d = new Date(ms);
	d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
	return d.toISOString().slice(0, 16);
}

function SharePanel({ art, onSaved }: { art: ArtifactDetail; onSaved: () => void }) {
	const toast = useToast();
	const [visibility, setVisibility] = useState<Visibility>(art.visibility);
	const [password, setPassword] = useState("");
	const [showPassword, setShowPassword] = useState(false);
	// A past expiry isn't a useful starting value (and the server rejects it): start from "Never".
	const initialExpires = art.expires_at && !art.expired ? toLocalInput(art.expires_at) : "";
	const [expires, setExpires] = useState(initialExpires);
	const [deleteOnExpiry, setDeleteOnExpiry] = useState(art.delete_on_expiry);
	const [busy, setBusy] = useState(false);
	const [confirmRegen, setConfirmRegen] = useState(false);

	useEffect(() => {
		setVisibility(art.visibility);
		setExpires(initialExpires);
		setDeleteOnExpiry(art.delete_on_expiry);
		setPassword("");
	}, [art.visibility, initialExpires, art.delete_on_expiry]);

	const expiresMs = expires ? new Date(expires).getTime() : null;
	// The field only holds minutes, so compare what it shows: an untouched field mustn't resend a rounded expiry.
	// An expired link always sends its new value, so saving reopens it.
	const sendExpiry = visibility !== "private" && (expires !== initialExpires || art.expired);
	// Auto-delete rides on the link's expiry, so it is only offered (and sent) while a shared link has a date.
	const canAutoDelete = visibility !== "private" && !!expiresMs;
	// One typed before switching to another option isn't part of the change.
	const newPassword = (visibility === "password" && password) || undefined;
	const dirty =
		visibility !== art.visibility ||
		!!newPassword ||
		sendExpiry ||
		(canAutoDelete && deleteOnExpiry !== art.delete_on_expiry);
	const needsPassword = visibility === "password" && !art.has_password && !password;

	const save = async () => {
		setBusy(true);
		try {
			// Only what was edited here, so saving one setting doesn't put back others changed elsewhere since. While it
			// shows a password, say so: if the share stopped using one, the save is refused instead of changing an open link.
			const saved = await api.share(art.id, {
				visibility: visibility === "password" || visibility !== art.visibility ? visibility : undefined,
				password: newPassword,
				expires_at: sendExpiry ? expiresMs : undefined,
				// Goes with a new date, which would otherwise pick up whatever the setting is by now.
				delete_on_expiry:
					canAutoDelete && (sendExpiry || deleteOnExpiry !== art.delete_on_expiry) ? deleteOnExpiry : undefined,
			});
			// Or the next save would send it again.
			setPassword("");
			toast(saved.visibility === "private" ? "Artifact is private" : "Sharing updated");
			onSaved();
		} catch (err) {
			toast(err instanceof Error ? err.message : "Couldn't update sharing", "error");
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className="stack">
			{art.url ? (
				<div className="share-link">
					<span className="share-url" title={art.url}>
						{art.url.replace(/^https?:\/\//, "")}
					</span>
					<CopyButton value={art.url} label="Copy link" className="btn btn-sm btn-primary" />
				</div>
			) : (
				<div className="share-link share-link-off">
					<Icon name="lock" size={16} />
					<span>No public link. Choose who can open it below to get one.</span>
				</div>
			)}
			{art.delete_on_expiry && art.expires_at && (art.expired || art.visibility === "private") ? (
				// Once expired, or while private, the expiry controls aren't shown, so offer the one-click way out here.
				<div className={art.expired ? "note note-warn note-temp" : "note note-temp"} role="status">
					<span>
						{art.expired ? (
							<>
								<strong>Expired {timeAgo(art.expires_at)}.</strong> Moves to trash within the hour.
							</>
						) : (
							<>
								<strong>Temporary.</strong> Moves to trash {formatDate(art.expires_at)} ({timeAgo(art.expires_at)}).
							</>
						)}
					</span>
					<button
						type="button"
						className="btn btn-sm"
						disabled={busy}
						onClick={async () => {
							setBusy(true);
							try {
								await api.share(art.id, { delete_on_expiry: false });
								toast("It will be kept");
								onSaved();
							} catch (err) {
								toast(err instanceof Error ? err.message : "Couldn't update sharing", "error");
							} finally {
								setBusy(false);
							}
						}}
					>
						Keep it
					</button>
				</div>
			) : art.expired && art.expires_at && art.visibility !== "private" ? (
				<p className="note note-warn" role="status">
					<strong>This link expired {timeAgo(art.expires_at)}.</strong> Visitors see a “Link expired” page. Save to reopen it
					with no expiry, or pick a new date below.
				</p>
			) : null}

			<fieldset className="radio-cards">
				<legend>Who can open it</legend>
				{VIS_OPTIONS.map((o) => (
					<label key={o.value} className="radio-card">
						<input
							type="radio"
							name="visibility"
							value={o.value}
							checked={visibility === o.value}
							onChange={() => setVisibility(o.value)}
						/>
						<Icon name={o.icon} size={20} />
						<span>
							<strong>{o.title}</strong>
							<span className="muted">{o.body}</span>
						</span>
					</label>
				))}
			</fieldset>

			{visibility === "password" ? (
				<div className="field">
					<label htmlFor="share-password">{art.has_password ? "New password" : "Password"}</label>
					<div className="input-affix">
						<input
							id="share-password"
							type={showPassword ? "text" : "password"}
							className="input"
							value={password}
							autoComplete="new-password"
							minLength={8}
							aria-describedby="share-password-hint"
							placeholder={art.has_password ? "Unchanged" : undefined}
							onChange={(e) => setPassword(e.target.value)}
						/>
						<button
							type="button"
							className="icon-btn"
							aria-label={showPassword ? "Hide password" : "Show password"}
							aria-pressed={showPassword}
							onClick={() => setShowPassword((s) => !s)}
						>
							<Icon name={showPassword ? "eyeOff" : "eye"} size={16} />
						</button>
					</div>
					<p className="hint" id="share-password-hint">
						{art.has_password ? "Leave blank to keep the current password. " : ""}
						At least 8 characters. Visitors enter it once; the page then stays open for them for 12 hours.
					</p>
					{art.visibility === "password" && art.failed_password_attempts_24h > 0 ? (
						<p className="hint" role="status">
							<strong>
								{art.failed_password_attempts_24h} failed password attempt{art.failed_password_attempts_24h === 1 ? "" : "s"} in
								the last 24 hours.
							</strong>{" "}
							Repeated guesses are slowed down. Changing the password resets this count.
						</p>
					) : null}
				</div>
			) : null}

			{visibility !== "private" ? (
				<div className="field">
					<span id="expiry-label">Link expires</span>
					<div className="chips expiry-presets" role="group" aria-labelledby="expiry-label">
						{EXPIRY_PRESETS.map(([label, days]) => (
							<button
								key={label}
								type="button"
								className="chip"
								aria-pressed={days === 0 ? !expires : undefined}
								onClick={() => setExpires(days ? toLocalInput(Date.now() + days * 86_400_000) : "")}
							>
								{label}
							</button>
						))}
					</div>
					<input
						type="datetime-local"
						className="input"
						aria-labelledby="expiry-label"
						value={expires}
						min={toLocalInput(Date.now() + 60_000)}
						onChange={(e) => setExpires(e.target.value)}
					/>
					<p className="hint">
						{expiresMs ? `Stops working ${formatDate(expiresMs)} (${timeAgo(expiresMs)}).` : "Works until you change it."}
					</p>
					{canAutoDelete ? (
						<label className="check-row">
							<input type="checkbox" checked={deleteOnExpiry} onChange={(e) => setDeleteOnExpiry(e.target.checked)} />
							<span>
								Move the artifact to trash when the link expires
								<span className="muted">For one-off hand-offs. You can restore it from Trash for 30 days.</span>
							</span>
						</label>
					) : null}
				</div>
			) : null}

			<button
				type="button"
				className={dirty ? "btn btn-primary" : "btn btn-quiet"}
				disabled={!dirty || needsPassword || busy}
				onClick={save}
			>
				{busy ? (
					"Saving…"
				) : !dirty ? (
					<>
						<Icon name="check" size={16} /> Sharing is up to date
					</>
				) : needsPassword ? (
					"Enter a password to save"
				) : (
					"Save sharing"
				)}
			</button>

			{art.visibility !== "private" ? (
				<div className="subtle-section">
					<p className="muted">
						Regenerating gives the artifact a new address. Anyone holding the old link, or already past the password, loses
						access.
					</p>
					<button type="button" className="btn btn-sm" onClick={() => setConfirmRegen(true)}>
						<Icon name="link" size={16} /> Regenerate link
					</button>
				</div>
			) : null}

			<ConfirmDialog
				open={confirmRegen}
				title="Regenerate the share link?"
				body={
					<>
						<code className="strike">{art.url?.replace(/^https?:\/\//, "")}</code> stops working immediately, including for
						visitors who already entered the password. Send the new link to anyone who should keep access.
					</>
				}
				confirmLabel="Regenerate link"
				destructive
				onClose={() => setConfirmRegen(false)}
				onConfirm={async () => {
					await api.share(art.id, { regenerate_link: true });
					setConfirmRegen(false);
					toast("New link created");
					onSaved();
				}}
			/>
		</div>
	);
}

function DetailsPanel({ art, onSaved, onDelete }: { art: ArtifactDetail; onSaved: () => void; onDelete: () => void }) {
	const [description, setDescription] = useState(art.description);
	const [saved, setSaved] = useState(false);
	const toast = useToast();
	useEffect(() => setDescription(art.description), [art.description]);
	const rows: [string, React.ReactNode][] = [
		["Type", KIND_LABEL[art.kind]],
		["Entry file", <code key="e">{art.entry}</code>],
		["Size", `${formatBytes(art.size_bytes)} · ${art.file_count} ${art.file_count === 1 ? "file" : "files"}`],
		["Published by", sourceLabel(art.source) || "—"],
		["Model", art.model || "—"],
		["Created", formatDate(art.created_at)],
		["Updated", formatDate(art.updated_at)],
		["ID", <code key="i">{art.id}</code>],
	];
	return (
		<div className="stack">
			<TagsField art={art} />
			<label className="field">
				<span className="field-label-row">
					Description
					<span className="saved" role="status">
						{saved ? (
							<>
								<Icon name="check" size={14} /> Saved
							</>
						) : (
							"Saves when you click away"
						)}
					</span>
				</span>
				<textarea
					className="input"
					rows={3}
					value={description}
					placeholder="What is this?"
					onChange={(e) => setDescription(e.target.value)}
					onBlur={async () => {
						if (description === art.description) return;
						try {
							await api.update(art.id, { description });
							setSaved(true);
							setTimeout(() => setSaved(false), 2400);
							onSaved();
						} catch (err) {
							toast(err instanceof Error ? err.message : "Couldn't save", "error");
						}
					}}
				/>
			</label>
			<dl className="meta-list">
				{rows.map(([k, v]) => (
					<div key={k}>
						<dt>{k}</dt>
						<dd>{v}</dd>
					</div>
				))}
			</dl>
			<div className="subtle-section">
				<button type="button" className="btn btn-danger-ghost" onClick={onDelete}>
					<Icon name="trash" size={16} /> Move to trash
				</button>
			</div>
		</div>
	);
}

/**
 * Tags save as soon as one is added or removed. Each save sends only what changed (add these, remove those), not
 * the whole list, so a stale copy here (a tag renamed in the sidebar meanwhile, or a save still in flight from
 * before the panel was reopened) can't undo someone else's change. Saves go out one at a time, in order.
 */
function TagsField({ art }: { art: ArtifactDetail }) {
	const all = useTags();
	const toast = useToast();
	const [tags, setTags] = useState(art.tags);
	const local = useRef(art.tags);
	const queue = useRef<Promise<unknown>>(Promise.resolve());
	const pending = useRef(0);
	const show = (next: string[]) => {
		local.current = next;
		setTags(next);
	};
	// Every fetch brings a new copy (a new array): once nothing of ours is still on its way, show exactly that, so a
	// change the server refused or reshaped (a merged spelling, say) never lingers here as if it were saved.
	useEffect(() => {
		if (pending.current === 0) show(art.tags);
	}, [art.tags]);
	const save = (next: string[]) => {
		const has = (list: string[], name: string) => list.some((t) => tagKey(t) === tagKey(name));
		const add = next.filter((t) => !has(local.current, t));
		const remove = local.current.filter((t) => !has(next, t));
		show(next);
		if (!add.length && !remove.length) return;
		pending.current++;
		queue.current = queue.current.then(async () => {
			try {
				await api.bulkTags([art.id], { add, remove });
			} catch (err) {
				toast(err instanceof Error ? err.message : "Couldn't save tags", "error");
			} finally {
				pending.current--;
				// Refreshes the sidebar's counts and this page (through its onTagsChanged listener); the new copy then
				// replaces what's shown above.
				if (pending.current === 0) notifyTagsChanged();
			}
		});
	};
	return (
		<div className="field">
			<span>Tags</span>
			<TagInput value={tags} onChange={save} suggestions={all} label="Add a tag" />
			<p className="hint">Group artifacts by project. Press Enter or type a comma to add one.</p>
		</div>
	);
}

function VersionsPanel({
	art,
	compareHref,
	restoring,
	onRestore,
	onPrune,
}: {
	art: ArtifactDetail;
	compareHref: string | null;
	restoring: number | null;
	onRestore: (version: number) => void;
	/** Asks to delete versions; the page confirms first. */
	onPrune: (target: PruneTarget) => void;
}) {
	const older = art.versions.length - 1;
	const [keep, setKeep] = useState("1");
	const keepN = Number(keep);
	const keepValid = Number.isInteger(keepN) && keepN >= 1 && keepN <= older;
	return (
		<div className="stack versions-panel">
			{/* Also here because the top bar's preview tools are hidden on phones. */}
			{compareHref ? (
				<Link href={compareHref} className="btn btn-sm versions-compare">
					<Icon name="compare" size={16} /> Compare versions
				</Link>
			) : null}
			<ol className="versions">
				{art.versions.map((v) => {
					const current = v.version === art.version;
					const viewing = v.version === art.viewing_version;
					return (
						<li key={v.version} aria-current={viewing ? "true" : undefined}>
							<Link href={current ? `/a/${art.id}` : `/a/${art.id}?v=${v.version}`} className="version">
								<span className="version-n">v{v.version}</span>
								<span className="version-text">
									<strong>{v.message || "Updated"}</strong>
									<span className="muted version-meta">
										<span title={formatDate(v.created_at)}>{timeAgo(v.created_at)}</span>
										{v.source ? <span>{sourceLabel(v.source)}</span> : null}
										{v.model ? <span>{v.model}</span> : null}
									</span>
								</span>
								{current ? <span className="pill">Current</span> : null}
							</Link>
							{current ? null : (
								<>
									<button
										type="button"
										className="btn btn-sm version-restore"
										aria-label={`Restore v${v.version}`}
										title={`Publish v${v.version} again as v${art.version + 1}`}
										disabled={restoring !== null}
										onClick={() => onRestore(v.version)}
									>
										{restoring === v.version ? "Restoring…" : "Restore"}
									</button>
									<button
										type="button"
										className="icon-btn icon-btn-sm version-delete"
										aria-label={`Delete v${v.version}`}
										title={`Delete v${v.version} to free space`}
										disabled={restoring !== null}
										onClick={() => onPrune({ version: v.version })}
									>
										<Icon name="trash" size={16} />
									</button>
								</>
							)}
						</li>
					);
				})}
			</ol>
			{older > 0 ? (
				<div className="subtle-section">
					<p className="muted">
						Old versions count toward your storage. Deleting them frees the space their files take, unless another version
						uses the same files. The current version is always kept.
					</p>
					<form
						className="row keep-latest"
						onSubmit={(e) => {
							e.preventDefault();
							if (keepValid) onPrune({ keep: keepN });
						}}
					>
						<label htmlFor="keep-latest">Keep the latest</label>
						<input
							id="keep-latest"
							type="number"
							className="input"
							inputMode="numeric"
							min={1}
							max={older}
							step={1}
							value={keep}
							onChange={(e) => setKeep(e.target.value)}
						/>
						<span>{keepN === 1 ? "version" : "versions"}</span>
						<button type="submit" className="btn btn-sm btn-danger-ghost" disabled={!keepValid || restoring !== null}>
							Delete the rest
						</button>
					</form>
				</div>
			) : null}
		</div>
	);
}

/**
 * Confirms deleting versions. They don't go to Trash, so it says exactly what goes and how much space that frees,
 * using the server's estimate.
 */
function PruneDialog({
	art,
	target,
	onClose,
	onDone,
}: {
	art: ArtifactDetail;
	target: PruneTarget | null;
	onClose: () => void;
	onDone: (res: PruneResult) => Promise<void>;
}) {
	const toast = useToast();
	const [estimate, setEstimate] = useState<PruneResult | null>(null);
	const [estimateFailed, setEstimateFailed] = useState(false);
	// Bumped to fetch the estimate again, e.g. after the server says the history changed.
	const [round, setRound] = useState(0);
	useEffect(() => {
		setEstimate(null);
		setEstimateFailed(false);
		if (!target) return;
		// Ignore an answer for a dialog that has since closed or changed.
		let live = true;
		api.estimatePrune(art.id, target).then(
			(res) => live && setEstimate(res),
			() => live && setEstimateFailed(true),
		);
		return () => {
			live = false;
		};
	}, [art.id, target, round]);

	const single = target && "version" in target ? target.version : null;
	const keep = target && "keep" in target ? target.keep : 0;
	const count = estimate?.versions.length;
	const kept = keep === 1 ? "the current version" : `the latest ${keep} versions`;
	const space = estimateFailed
		? "Couldn't work out how much space this frees."
		: !estimate
			? "Working out how much space this frees…"
			: estimate.freed_bytes > 0
				? `Frees ${formatBytes(estimate.freed_bytes)}.`
				: "Frees no space: other versions use the same files.";
	let what: string;
	if (single !== null) what = `v${single} is deleted for good, along with its preview links.`;
	else if (count === 0) what = `Nothing to delete: there are no versions older than ${kept}.`;
	else if (estimate && count === 1) what = `v${estimate.versions[0]} is deleted for good. Only ${kept} ${keep === 1 ? "stays" : "stay"}.`;
	else if (estimate) what = `${count} versions, v${estimate.versions[0]} and everything before it, are deleted for good. Only ${kept} ${keep === 1 ? "stays" : "stay"}.`;
	else if (estimateFailed) what = "Couldn't load which versions this would delete, so nothing can be deleted yet. Close this and try again.";
	else what = `Every version except ${kept} is deleted for good.`;
	const nothingToDo = count === 0 || (single === null && estimateFailed);
	return (
		<ConfirmDialog
			open={target !== null}
			title={single !== null ? `Delete v${single} for good?` : `Keep only ${kept}?`}
			body={
				<>
					<p>
						{what}
						{nothingToDo ? null : " Deleted versions don't go to Trash and can't be restored."}
					</p>
					{nothingToDo ? null : (
						<p>
							<strong>{space}</strong>
						</p>
					)}
				</>
			}
			confirmLabel={single !== null ? `Delete v${single}` : count ? `Delete ${count} ${count === 1 ? "version" : "versions"}` : "Delete"}
			// "Keep N" needs the estimate: what gets deleted is exactly the list shown, sent as `expect`.
			confirmDisabled={count === 0 || (single === null && !estimate)}
			destructive
			onClose={onClose}
			onConfirm={async () => {
				if (!target) return;
				try {
					await onDone(await api.prune(art.id, target, estimate?.versions));
				} catch (err) {
					toast(err instanceof Error ? err.message : "Couldn't delete", "error");
					// E.g. a new version landed: show what "keep N" means now before the user confirms again.
					if (err instanceof ApiError && err.status === 409) setRound((r) => r + 1);
				}
			}}
		/>
	);
}

const EXT_ICON: [RegExp, string][] = [
	[/\.html?$/, "html"],
	[/\.(md|markdown)$/, "markdown"],
	[/\.(png|jpe?g|gif|webp|avif|svg|ico)$/, "image"],
	[/\.(mp4|webm|mov|m4v)$/, "video"],
	[/\.(mp3|wav|ogg|m4a|flac)$/, "audio"],
	[/\.pdf$/, "pdf"],
	[/\.(csv|tsv|json|ya?ml|xml|toml)$/, "data"],
	[/\.(js|mjs|ts|tsx|jsx|css|py|rb|go|rs|sh|java|c|cpp|h)$/, "code"],
	[/\.txt$/, "text"],
];
const fileIcon = (path: string) => EXT_ICON.find(([re]) => re.test(path.toLowerCase()))?.[1] ?? "file";

function FilesPanel({ art }: { art: ArtifactDetail }) {
	const base = art.preview_url;
	return (
		<ul className="files">
			{art.files.map((f) => {
				const href = `${base}${f.path.split("/").map(encodeURIComponent).join("/")}`;
				return (
					<li key={f.path}>
						<Icon name={fileIcon(f.path)} size={16} />
						<a href={href} target="_blank" rel="noreferrer" className="file-path" title={f.path}>
							{f.path}
							{f.path === art.viewing_entry ? <span className="pill">entry</span> : null}
						</a>
						<span className="muted file-size">{formatBytes(f.size)}</span>
						<a href={`${href}?download=1`} className="icon-btn icon-btn-sm" aria-label={`Download ${f.path}`} title="Download">
							<Icon name="download" size={16} />
						</a>
					</li>
				);
			})}
		</ul>
	);
}
