import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	ApiError,
	api,
	type ArtifactDetail,
	type CompareSide,
	type Comparison,
	type FileChange,
	formatBytes,
	formatDate,
	timeAgo,
	type Version,
} from "../api.ts";
import { Icon } from "../components.tsx";
import { pickPair } from "../compare.ts";
import { chunkDiff, type DiffLine, diffLines, splitLines } from "../diff.ts";
import { Link, navigate, useLocation } from "../router.tsx";

type View = "preview" | "changes";
type Mode = "swipe" | "side";
type Device = "desktop" | "tablet" | "phone";
type ChangedFile = Comparison["files"][number];

const VIEWS: [View, string][] = [
	["preview", "Preview"],
	["changes", "Changes"],
];

/** Same sandbox as the artifact page's preview: these are the owner's own pages, one artifact at a time. */
const SANDBOX = "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads";

const fileUrl = (side: CompareSide, path: string) => `${side.preview_url}${path.split("/").map(encodeURIComponent).join("/")}`;

export function ComparePage({ id }: { id: string }) {
	const { search } = useLocation();
	const fromParam = Number(search.get("from")) || undefined;
	const toParam = Number(search.get("to")) || undefined;
	const [art, setArt] = useState<ArtifactDetail | null>(null);
	const [cmp, setCmp] = useState<Comparison | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [view, setView] = useState<View>("preview");
	const [mode, setMode] = useState<Mode>("swipe");
	const [device, setDevice] = useState<Device>("desktop");
	const [sync, setSync] = useState(true);
	const [frameKey, setFrameKey] = useState(0);

	const showError = (err: unknown) =>
		setError(err instanceof ApiError && err.status === 404 ? "Artifact not found" : err instanceof Error ? err.message : String(err));

	useEffect(() => {
		api.get(id).then(setArt, showError);
	}, [id]);

	const pair = art ? pickPair(art.versions.map((v) => v.version), fromParam, toParam) : null;
	const [from, to] = pair ?? [0, 0];

	// Only the latest request may land, so switching versions quickly can't leave an older pair on screen.
	const seq = useRef(0);
	const load = useCallback(async () => {
		if (!from || !to) return;
		const n = ++seq.current;
		try {
			const next = await api.compare(id, from, to);
			if (n !== seq.current) return;
			setCmp(next);
			setError(null);
		} catch (err) {
			if (n === seq.current) showError(err);
		}
	}, [id, from, to]);

	useEffect(() => {
		void load();
	}, [load]);

	const choose = (a: number, b: number) => navigate(`/a/${id}/compare?from=${a}&to=${b}`, { replace: true });

	if (error) {
		return (
			<div className="page">
				<div className="empty" role="alert">
					<Icon name="file" size={28} />
					<h2>{error === "Artifact not found" ? "This artifact isn't here" : "Couldn't compare these versions"}</h2>
					<p>{error === "Artifact not found" ? "It may have been deleted, or the link belongs to a different account." : error}</p>
					<div className="row">
						<Link href={error === "Artifact not found" ? "/" : `/a/${id}`} className="btn btn-primary">
							{error === "Artifact not found" ? "Back to artifacts" : "Back to the artifact"}
						</Link>
					</div>
				</div>
			</div>
		);
	}

	if (art && !pair) {
		return (
			<div className="page">
				<div className="empty">
					<Icon name="history" size={28} />
					<h2>Only one version so far</h2>
					<p>Each change to “{art.title}” adds a version. Once there are two, you can compare them here.</p>
					<div className="row">
						<Link href={`/a/${id}`} className="btn btn-primary">
							Back to the artifact
						</Link>
					</div>
				</div>
			</div>
		);
	}

	// While a new pair loads, the old one stays out of view instead of being shown under the new labels.
	const current = cmp && cmp.from.version === from && cmp.to.version === to ? cmp : null;
	const changed = current ? current.files.filter((f) => f.status !== "unchanged") : [];

	return (
		<div className="detail compare">
			<header className="detail-bar compare-bar">
				<Link href={`/a/${id}`} className="icon-btn" aria-label="Back to the artifact" title="Back to the artifact">
					<Icon name="back" size={20} />
				</Link>
				<div className="detail-title">
					<h1 className="compare-title">Compare versions</h1>
					<div className="detail-sub">
						<span className="muted compare-of">{art ? art.title : " "}</span>
					</div>
				</div>
				{art ? (
					<div className="compare-picks">
						<VersionSelect label="Left version" value={from} other={to} versions={art.versions} onChange={(v) => choose(v, to)} />
						<button
							type="button"
							className="icon-btn"
							aria-label="Swap sides"
							title="Swap sides"
							onClick={() => choose(to, from)}
						>
							<Icon name="swap" size={16} />
						</button>
						<VersionSelect label="Right version" value={to} other={from} versions={art.versions} onChange={(v) => choose(from, v)} />
					</div>
				) : null}
			</header>

			<div className="compare-toolbar">
				<div className="tabs compare-tabs" role="tablist" aria-label="Compare" onKeyDown={(e) => tabKeys(e, view, setView)}>
					{VIEWS.map(([v, label]) => (
						<button
							key={v}
							id={`compare-tab-${v}`}
							type="button"
							role="tab"
							aria-selected={view === v}
							aria-controls={`compare-${v}`}
							tabIndex={view === v ? 0 : -1}
							onClick={() => setView(v)}
						>
							{label}
							{v === "changes" && current ? <span className="tab-count">{changed.length}</span> : null}
						</button>
					))}
				</div>
				{view === "preview" ? (
					<div className="compare-tools">
						<div className="seg" role="group" aria-label="Layout">
							<button type="button" aria-pressed={mode === "swipe"} aria-label="Swipe" title="Swipe" onClick={() => setMode("swipe")}>
								<Icon name="compare" size={16} />
							</button>
							<button
								type="button"
								aria-pressed={mode === "side"}
								aria-label="Side by side"
								title="Side by side"
								onClick={() => setMode("side")}
							>
								<Icon name="columns" size={16} />
							</button>
						</div>
						<div className="seg compare-devices" role="group" aria-label="Preview width">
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
							className="chip"
							aria-pressed={sync}
							title="When you scroll one side, the other follows"
							onClick={() => setSync((s) => !s)}
						>
							Scroll together
						</button>
						<button
							type="button"
							className="icon-btn"
							aria-label="Reload previews"
							title="Reload previews"
							// Refetch first: preview URLs are capabilities that expire after 2 hours.
							onClick={() => void load().then(() => setFrameKey((k) => k + 1))}
						>
							<Icon name="refresh" size={16} />
						</button>
					</div>
				) : null}
			</div>

			{current ? (
				<>
					<VisualCompare
						cmp={current}
						title={art?.title ?? ""}
						mode={mode}
						device={device}
						sync={sync}
						frameKey={frameKey}
						hidden={view !== "preview"}
					/>
					<Changes id={id} cmp={current} hidden={view !== "changes"} />
				</>
			) : (
				<div className="compare-stage" aria-busy="true" aria-label="Loading comparison">
					<div className="sk sk-frame" />
				</div>
			)}
		</div>
	);
}

function tabKeys(e: React.KeyboardEvent, view: View, setView: (v: View) => void) {
	const i = VIEWS.findIndex(([v]) => v === view);
	let next = -1;
	if (e.key === "ArrowRight") next = (i + 1) % VIEWS.length;
	else if (e.key === "ArrowLeft") next = (i - 1 + VIEWS.length) % VIEWS.length;
	else if (e.key === "Home") next = 0;
	else if (e.key === "End") next = VIEWS.length - 1;
	if (next < 0) return;
	e.preventDefault();
	const v = VIEWS[next]![0];
	setView(v);
	requestAnimationFrame(() => document.getElementById(`compare-tab-${v}`)?.focus());
}

function VersionSelect({
	label,
	value,
	other,
	versions,
	onChange,
}: {
	label: string;
	value: number;
	other: number;
	versions: Version[];
	onChange: (v: number) => void;
}) {
	return (
		<select className="select compare-select" aria-label={label} title={label} value={value} onChange={(e) => onChange(Number(e.target.value))}>
			{versions.map((v) => (
				// The other side's version is disabled: comparing a version with itself shows nothing.
				<option key={v.version} value={v.version} disabled={v.version === other}>
					v{v.version} · {v.message || "Updated"} · {timeAgo(v.created_at)}
				</option>
			))}
		</select>
	);
}

// Visual compare -------------------------------------------------------------------

/**
 * Both versions in frames of the same size: stacked with a draggable divider (swipe), or next to each other.
 * The frames stay mounted when the layout changes, so switching doesn't reload them or lose their scroll.
 */
function VisualCompare({
	cmp,
	title,
	mode,
	device,
	sync,
	frameKey,
	hidden,
}: {
	cmp: Comparison;
	title: string;
	mode: Mode;
	device: Device;
	sync: boolean;
	frameKey: number;
	hidden: boolean;
}) {
	const viewRef = useRef<HTMLDivElement>(null);
	const frameA = useRef<HTMLIFrameElement>(null);
	const frameB = useRef<HTMLIFrameElement>(null);
	const [split, setSplit] = useState(50);
	const [dragging, setDragging] = useState(false);
	const sides = [cmp.from, cmp.to] as const;
	const origin = new URL(cmp.from.preview_url).origin;
	const frameUrls = `${cmp.from.preview_url} ${cmp.to.preview_url} ${frameKey}`;
	// Stable across renders: the hook's effects depend on it, and dragging re-renders on every move.
	const frames = useMemo(() => [frameA, frameB], []);
	const linked = useScrollSync(frames, sync, origin, frameUrls);

	const moveTo = (clientX: number) => {
		const r = viewRef.current?.getBoundingClientRect();
		if (r && r.width > 0) setSplit(clamp(((clientX - r.left) / r.width) * 100));
	};
	const onKey = (e: React.KeyboardEvent) => {
		const big = 10;
		const small = e.shiftKey ? big : 2;
		const next =
			e.key === "ArrowLeft" || e.key === "ArrowDown"
				? split - small
				: e.key === "ArrowRight" || e.key === "ArrowUp"
					? split + small
					: e.key === "PageDown"
						? split - big
						: e.key === "PageUp"
							? split + big
							: e.key === "Home"
								? 0
								: e.key === "End"
									? 100
									: null;
		if (next === null) return;
		e.preventDefault();
		setSplit(clamp(next));
	};

	const shown = Math.round(split);
	const unlinked = sides.filter((_, i) => linked[i] === false);

	return (
		<section className="compare-stage" id="compare-preview" role="tabpanel" aria-labelledby="compare-tab-preview" hidden={hidden}>
			{sync && unlinked.length ? (
				<p className="compare-hint" role="status">
					<Icon name="alert" size={14} />
					{unlinked.length === 2 ? "These pages" : `v${unlinked[0]!.version}`} can't share{" "}
					{unlinked.length === 2 ? "their" : "its"} scroll position, so scroll each side yourself.
				</p>
			) : null}
			<div
				ref={viewRef}
				className={`compare-view compare-${mode} compare-${device}${dragging ? " is-dragging" : ""}`}
				style={{ "--split": `${split}%` } as React.CSSProperties}
			>
				{sides.map((side, i) => (
					<div key={i} className={`compare-pane compare-pane-${i === 0 ? "a" : "b"}`}>
						<div className="compare-label" title={formatDate(side.created_at)}>
							<strong>v{side.version}</strong>
							<span className="muted">
								{side.message || "Updated"} · {timeAgo(side.created_at)}
							</span>
						</div>
						<iframe
							key={`${side.preview_url}-${frameKey}`}
							ref={i === 0 ? frameA : frameB}
							src={side.preview_url}
							title={`v${side.version} of ${title}`}
							sandbox={SANDBOX}
							allow="fullscreen; clipboard-write; autoplay"
						/>
					</div>
				))}
				{mode === "swipe" ? (
					<div
						className="swipe-handle"
						role="slider"
						tabIndex={0}
						aria-label={`Divider: v${cmp.from.version} on the left, v${cmp.to.version} on the right`}
						aria-orientation="horizontal"
						aria-valuemin={0}
						aria-valuemax={100}
						aria-valuenow={shown}
						aria-valuetext={`${shown}% v${cmp.from.version}, ${100 - shown}% v${cmp.to.version}`}
						onKeyDown={onKey}
						onPointerDown={(e) => {
							if (e.pointerType === "mouse" && e.button !== 0) return;
							e.preventDefault();
							e.currentTarget.focus();
							// Capture keeps the drag going when the pointer crosses into a frame, which would otherwise take the events.
							e.currentTarget.setPointerCapture(e.pointerId);
							setDragging(true);
							moveTo(e.clientX);
						}}
						onPointerMove={(e) => {
							if (e.currentTarget.hasPointerCapture(e.pointerId)) moveTo(e.clientX);
						}}
						onPointerUp={() => setDragging(false)}
						onPointerCancel={() => setDragging(false)}
						onLostPointerCapture={() => setDragging(false)}
					>
						<span className="swipe-knob" aria-hidden="true">
							<Icon name="swipe" size={16} />
						</span>
					</div>
				) : null}
			</div>
		</section>
	);
}

const clamp = (n: number) => Math.min(100, Math.max(0, n));

type Pos = { x: number; y: number };

/**
 * Links the two frames' scrolling. They're on the content origin, so the dashboard can't read or set their scroll
 * position itself; pages opened for comparing carry a small script (content.ts) that posts "ready" and "scroll"
 * and follows "scrollTo". Messages are only taken from those two frames, on that origin.
 *
 * Returns, per frame, whether it is linked: true once its script answers, false if it loaded and stayed silent
 * (a PDF, an image, or a page whose own policy blocks the script), undefined while still loading. A page says
 * "leave" before a link inside the frame replaces it, so the next page is checked afresh.
 */
function useScrollSync(frames: RefObject<HTMLIFrameElement | null>[], enabled: boolean, origin: string, resetKey: string) {
	const [ready, setReady] = useState<[boolean, boolean]>([false, false]);
	const [silent, setSilent] = useState<[boolean, boolean]>([false, false]);
	const pos = useRef<[Pos | null, Pos | null]>([null, null]);
	const enabledRef = useRef(enabled);

	useEffect(() => {
		setReady([false, false]);
		setSilent([false, false]);
		pos.current = [null, null];
	}, [resetKey]);

	const send = useCallback(
		(i: number, p: Pos) => frames[i]?.current?.contentWindow?.postMessage({ artifactsCompare: "scrollTo", ...p }, origin),
		[frames, origin],
	);

	// Turning sync on brings the right side to where the left one is.
	useEffect(() => {
		enabledRef.current = enabled;
		const left = pos.current[0];
		if (enabled && left) {
			send(1, left);
			pos.current[1] = left;
		}
	}, [enabled, send]);

	useEffect(() => {
		const onMessage = (e: MessageEvent) => {
			if (e.origin !== origin) return;
			const i = frames.findIndex((f) => f.current !== null && f.current.contentWindow === e.source);
			if (i < 0) return;
			const d = e.data as { artifactsCompare?: unknown; x?: unknown; y?: unknown } | null;
			if (!d || typeof d !== "object") return;
			const p = { x: Number(d.x), y: Number(d.y) };
			if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return;
			const other = 1 - i;
			if (d.artifactsCompare === "leave") {
				setReady((r) => (i === 0 ? [false, r[1]] : [r[0], false]));
				setSilent((s) => (i === 0 ? [false, s[1]] : [s[0], false]));
				pos.current[i] = null;
			} else if (d.artifactsCompare === "ready") {
				setReady((r) => (r[i] ? r : i === 0 ? [true, r[1]] : [r[0], true]));
				pos.current[i] = p;
				// A side that (re)loads, e.g. after following a link, picks up where the other one is.
				const there = pos.current[other];
				if (enabledRef.current && there) {
					send(i, there);
					pos.current[i] = there;
				}
			} else if (d.artifactsCompare === "scroll") {
				pos.current[i] = p;
				if (enabledRef.current) {
					send(other, p);
					pos.current[other] = p;
				}
			} else if (d.artifactsCompare === "at") {
				// Where a sent position actually landed (a shorter page stops at its end). Stored for the next time sync is
				// turned on or a side reloads, and not passed on: the other side is already where it should be.
				pos.current[i] = p;
			}
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [frames, origin, send]);

	// A frame that loaded without saying "ready" has no script to talk to. The message can arrive just after the
	// load event, so wait a moment before calling it silent.
	useEffect(() => {
		const timers: number[] = [];
		const cleanups = frames.map((f, i) => {
			const el = f.current;
			if (!el) return () => {};
			const onLoad = () =>
				timers.push(window.setTimeout(() => setSilent((s) => (s[i] ? s : i === 0 ? [true, s[1]] : [s[0], true])), 1200));
			el.addEventListener("load", onLoad);
			return () => el.removeEventListener("load", onLoad);
		});
		return () => {
			cleanups.forEach((c) => c());
			timers.forEach((t) => clearTimeout(t));
		};
	}, [frames, resetKey]);

	return [0, 1].map((i) => (ready[i] ? true : silent[i] ? false : undefined));
}

// Changes --------------------------------------------------------------------------

const CHANGE_LABEL: Record<FileChange, string> = { added: "Added", removed: "Removed", changed: "Changed", unchanged: "Same" };

function Changes({ id, cmp, hidden }: { id: string; cmp: Comparison; hidden: boolean }) {
	const changed = useMemo(() => cmp.files.filter((f) => f.status !== "unchanged"), [cmp]);
	const unchanged = cmp.files.filter((f) => f.status === "unchanged");
	const [selected, setSelected] = useState<string | null>(changed[0]?.path ?? null);
	const [showUnchanged, setShowUnchanged] = useState(false);
	const detailRef = useRef<HTMLDivElement>(null);
	const file = changed.find((f) => f.path === selected) ?? null;
	const a = cmp.from.version;
	const b = cmp.to.version;

	const counts = (["changed", "added", "removed"] as const)
		.map((s) => [s, changed.filter((f) => f.status === s).length] as const)
		.filter(([, n]) => n > 0)
		.map(([s, n]) => `${n} ${s}`);

	const select = (path: string) => {
		setSelected(path);
		// On a phone the diff is below the list; bring it into view.
		if (window.matchMedia("(max-width: 860px)").matches) {
			requestAnimationFrame(() => detailRef.current?.scrollIntoView({ block: "start" }));
		}
	};

	return (
		<section className="compare-changes" id="compare-changes" role="tabpanel" aria-labelledby="compare-tab-changes" hidden={hidden}>
			<div className="change-list">
				<p className="change-summary">
					<strong>
						From v{a} to v{b}
					</strong>
					<span className="muted">
						{counts.length ? counts.join(", ") : "No files changed"}
						{unchanged.length ? `, ${unchanged.length} unchanged` : ""}
					</span>
				</p>
				{cmp.from.entry !== cmp.to.entry ? (
					<p className="note">
						v{a} opens <code>{cmp.from.entry}</code>; v{b} opens <code>{cmp.to.entry}</code>.
					</p>
				) : null}
				{changed.length ? (
					<ul className="files change-files">
						{changed.map((f) => (
							<li key={f.path}>
								<button
									type="button"
									className="change-file"
									aria-current={f.path === selected ? "true" : undefined}
									onClick={() => select(f.path)}
								>
									<span className={`change-badge change-${f.status}`}>{CHANGE_LABEL[f.status]}</span>
									<span className="file-path" title={f.path}>
										{f.path}
									</span>
									<span className="muted file-size">{sizeChange(f)}</span>
								</button>
							</li>
						))}
					</ul>
				) : null}
				{unchanged.length ? (
					<>
						<button
							type="button"
							className="btn btn-sm change-more"
							aria-expanded={showUnchanged}
							onClick={() => setShowUnchanged((s) => !s)}
						>
							{showUnchanged ? "Hide" : "Show"} {unchanged.length} unchanged {unchanged.length === 1 ? "file" : "files"}
						</button>
						{showUnchanged ? (
							<ul className="files change-files">
								{unchanged.map((f) => (
									<li key={f.path}>
										<span className="change-badge change-unchanged">{CHANGE_LABEL.unchanged}</span>
										<span className="file-path" title={f.path}>
											{f.path}
										</span>
										<span className="muted file-size">{formatBytes(f.to!.size)}</span>
									</li>
								))}
							</ul>
						) : null}
					</>
				) : null}
			</div>
			<div className="change-detail" ref={detailRef}>
				{file ? (
					<FileDiff key={`${a}-${b}-${file.path}`} id={id} cmp={cmp} file={file} />
				) : (
					<div className="empty compare-empty">
						<Icon name="check" size={28} />
						<h2>Same files in both versions</h2>
						<p>
							{cmp.from.entry !== cmp.to.entry
								? "Only the file each version opens with is different."
								: "Nothing differs between these two versions."}
						</p>
					</div>
				)}
			</div>
		</section>
	);
}

function sizeChange(f: ChangedFile): string {
	if (!f.from) return formatBytes(f.to!.size);
	if (!f.to) return formatBytes(f.from.size);
	return f.from.size === f.to.size ? formatBytes(f.to.size) : `${formatBytes(f.from.size)} → ${formatBytes(f.to.size)}`;
}

function FileDiff({ id, cmp, file }: { id: string; cmp: Comparison; file: ChangedFile }) {
	const tooBig = Math.max(file.from?.size ?? 0, file.to?.size ?? 0) > cmp.max_diff_bytes;
	const isImage = (f: ChangedFile["from"]) => !!f && f.content_type.startsWith("image/");
	const [texts, setTexts] = useState<{ a: string; b: string } | null>(null);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (!file.text || tooBig) return;
		let live = true;
		const read = (v: number, has: boolean) => (has ? api.fileText(id, v, file.path).then((r) => r.text) : Promise.resolve(""));
		Promise.all([read(cmp.from.version, !!file.from), read(cmp.to.version, !!file.to)]).then(
			([a, b]) => live && setTexts({ a, b }),
			(err) => live && setError(err instanceof Error ? err.message : String(err)),
		);
		return () => {
			live = false;
		};
	}, [id, cmp.from.version, cmp.to.version, file, tooBig]);

	const result = useMemo(() => (texts ? diffLines(splitLines(texts.a), splitLines(texts.b)) : null), [texts]);

	const opens = (
		<span className="row change-open">
			{file.from ? (
				<a className="btn btn-sm" href={fileUrl(cmp.from, file.path)} target="_blank" rel="noreferrer">
					Open v{cmp.from.version}
				</a>
			) : null}
			{file.to ? (
				<a className="btn btn-sm" href={fileUrl(cmp.to, file.path)} target="_blank" rel="noreferrer">
					Open v{cmp.to.version}
				</a>
			) : null}
		</span>
	);

	let body: React.ReactNode;
	if (!file.text && (isImage(file.from) || isImage(file.to))) {
		body = (
			<div className="change-images">
				{([cmp.from, cmp.to] as const).map((side, i) => {
					const f = i === 0 ? file.from : file.to;
					return (
						<figure key={side.version}>
							{f && isImage(f) ? (
								<img src={`${fileUrl(side, file.path)}?raw=1`} alt={`${file.path} in v${side.version}`} />
							) : f ? (
								<div className="change-none">Not an image in this version</div>
							) : (
								<div className="change-none">Not in this version</div>
							)}
							<figcaption className="muted">
								v{side.version}
								{f ? ` · ${formatBytes(f.size)}` : ""}
							</figcaption>
						</figure>
					);
				})}
			</div>
		);
	} else if (!file.text) {
		body = <p className="note">This isn't a text file, so its changes can't be shown line by line. Open each version to compare.</p>;
	} else if (tooBig) {
		body = (
			<p className="note">
				This file is over {formatBytes(cmp.max_diff_bytes)}, too big to compare line by line here. Open each version to compare.
			</p>
		);
	} else if (error) {
		body = (
			<p className="note note-warn" role="alert">
				Couldn't load this file: {error}
			</p>
		);
	} else if (!result || !texts) {
		body = (
			<p className="muted" aria-busy="true">
				Loading…
			</p>
		);
	} else if (!result.ok) {
		body = (
			<p className="note">
				This file has too many lines to compare here (the limit is 50,000 per version). Open each version to compare.
			</p>
		);
	} else if (result.added === 0 && result.removed === 0) {
		// An empty file that was added or removed has no lines on either side either.
		body =
			file.status === "changed" ? (
				<p className="note">The lines are the same; only line endings or the newline at the end of the file changed.</p>
			) : (
				<p className="note">
					This file is empty. It was {file.status} in v{cmp.to.version}.
				</p>
			);
	} else {
		body = (
			<>
				{result.approximate ? (
					<p className="note">
						Most of this file changed, so the changed part is shown as removed, then added, rather than matched line by line.
					</p>
				) : null}
				<DiffTable lines={result.lines} label={`Changes to ${file.path} from v${cmp.from.version} to v${cmp.to.version}`} />
			</>
		);
	}

	return (
		<div className="stack change-file-detail">
			<div className="change-head">
				<span className={`change-badge change-${file.status}`}>{CHANGE_LABEL[file.status]}</span>
				<code className="change-path" title={file.path}>
					{file.path}
				</code>
				{result?.ok && (result.added || result.removed) ? (
					<span className="change-counts">
						<span className="diff-plus">+{result.added}</span> <span className="diff-minus">−{result.removed}</span>
					</span>
				) : null}
				<span className="grow" />
				{opens}
			</div>
			{body}
		</div>
	);
}

/** Rows rendered before "Show more": a whole new 50,000-line file shouldn't build that many rows at once. */
const ROWS_PER_PAGE = 2000;

function DiffTable({ lines, label }: { lines: DiffLine[]; label: string }) {
	const chunks = useMemo(() => chunkDiff(lines), [lines]);
	const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
	const [limit, setLimit] = useState(ROWS_PER_PAGE);

	const rows: React.ReactNode[] = [];
	let count = 0;
	let more = false;
	chunks.forEach((chunk, ci) => {
		if (more) return;
		if (chunk.kind === "gap" && !expanded.has(ci)) {
			count++;
			rows.push(
				<tr key={`g${ci}`} className="diff-gap">
					<td colSpan={3}>
						<button type="button" onClick={() => setExpanded((s) => new Set(s).add(ci))}>
							Show {chunk.lines.length} unchanged lines
						</button>
					</td>
				</tr>,
			);
			return;
		}
		for (let li = 0; li < chunk.lines.length; li++) {
			if (count >= limit) {
				more = true;
				return;
			}
			const l = chunk.lines[li]!;
			count++;
			rows.push(
				<tr key={`${ci}-${li}`} className={`diff-${l.kind}`}>
					<td className="diff-n">{l.kind === "add" ? "" : l.a}</td>
					<td className="diff-n">{l.kind === "del" ? "" : l.b}</td>
					<td className="diff-text">
						<span className="diff-sign" aria-hidden="true">
							{l.kind === "add" ? "+" : l.kind === "del" ? "−" : " "}
						</span>
						{l.kind === "same" ? null : <span className="sr-only">{l.kind === "add" ? "Added: " : "Removed: "}</span>}
						{l.text}
					</td>
				</tr>,
			);
		}
	});

	return (
		<div className="diff-wrap">
			<table className="diff" aria-label={label}>
				<thead className="sr-only">
					<tr>
						<th scope="col">Left line</th>
						<th scope="col">Right line</th>
						<th scope="col">Text</th>
					</tr>
				</thead>
				<tbody>{rows}</tbody>
			</table>
			{more ? (
				<button type="button" className="btn btn-sm diff-more" onClick={() => setLimit((n) => n + ROWS_PER_PAGE)}>
					Show more lines
				</button>
			) : null}
		</div>
	);
}
