import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { type Artifact, formatStorage, type Kind, type StorageUsage } from "./api.ts";

// Icons ------------------------------------------------------------------------

const PATHS: Record<string, ReactNode> = {
	grid: (
		<>
			<rect x="3" y="3" width="7" height="7" rx="1.5" />
			<rect x="14" y="3" width="7" height="7" rx="1.5" />
			<rect x="3" y="14" width="7" height="7" rx="1.5" />
			<rect x="14" y="14" width="7" height="7" rx="1.5" />
		</>
	),
	globe: (
		<>
			<circle cx="12" cy="12" r="9" />
			<path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" />
		</>
	),
	lock: (
		<>
			<rect x="4" y="11" width="16" height="10" rx="2" />
			<path d="M8 11V7a4 4 0 0 1 8 0v4" />
		</>
	),
	key: (
		<>
			<circle cx="7.5" cy="15.5" r="4.5" />
			<path d="m10.7 12.3 9.3-9.3M16 7l3 3M14 9l2 2" />
		</>
	),
	settings: (
		<>
			<circle cx="12" cy="12" r="3" />
			<path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z" />
		</>
	),
	shield: <path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6l-8-3Z" />,
	search: (
		<>
			<circle cx="11" cy="11" r="7" />
			<path d="m20 20-3.5-3.5" />
		</>
	),
	external: <path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />,
	link: <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />,
	copy: (
		<>
			<rect x="9" y="9" width="11" height="11" rx="2" />
			<path d="M5 15V5a1 1 0 0 1 1-1h9" />
		</>
	),
	check: <path d="m5 12 5 5L20 7" />,
	trash: <path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3" />,
	back: <path d="M15 18l-6-6 6-6" />,
	close: <path d="M6 6l12 12M18 6 6 18" />,
	history: (
		<>
			<path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
			<path d="M3 3v5h5M12 7v5l3 3" />
		</>
	),
	file: (
		<>
			<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Z" />
			<path d="M14 3v5h5" />
		</>
	),
	download: <path d="M12 4v11M7 10l5 5 5-5M5 20h14" />,
	maximize: <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />,
	monitor: (
		<>
			<rect x="3" y="4" width="18" height="12" rx="2" />
			<path d="M8 20h8M12 16v4" />
		</>
	),
	phone: (
		<>
			<rect x="7" y="2.5" width="10" height="19" rx="2" />
			<path d="M11 18.5h2" />
		</>
	),
	tablet: (
		<>
			<rect x="4.5" y="2.5" width="15" height="19" rx="2" />
			<path d="M11 18.5h2" />
		</>
	),
	logout: <path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3M10 17l5-5-5-5M15 12H4" />,
	alert: (
		<>
			<circle cx="12" cy="12" r="9" />
			<path d="M12 7.5v5.5M12 16.5v.01" />
		</>
	),
	eye: (
		<>
			<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z" />
			<circle cx="12" cy="12" r="3" />
		</>
	),
	eyeOff: <path d="M3 3l18 18M10.6 5.1A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4.1M6.6 6.6A17 17 0 0 0 2 12s3.6 7 10 7a9.7 9.7 0 0 0 5.4-1.6M9.9 9.9a3 3 0 0 0 4.2 4.2" />,
	pencil: <path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4ZM13.5 6.5l4 4" />,
	refresh: <path d="M20 12a8 8 0 1 1-2.34-5.66M20 4v5h-5" />,
	plus: <path d="M12 5v14M5 12h14" />,
	tag: (
		<>
			<path d="M3 12V4a1 1 0 0 1 1-1h8l9 9-9 9-9-9Z" />
			<circle cx="7.5" cy="7.5" r="1.5" />
		</>
	),
	users: (
		<>
			<circle cx="9" cy="8" r="3.5" />
			<path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.5a3.5 3.5 0 0 1 0 7M18 14a6 6 0 0 1 3.5 6" />
		</>
	),
	plug: <path d="M9 2v6M15 2v6M6 8h12v3a6 6 0 0 1-12 0V8ZM12 17v5" />,
	sidebar: (
		<>
			<rect x="3" y="4" width="18" height="16" rx="2" />
			<path d="M9 4v16" />
		</>
	),
	panel: (
		<>
			<rect x="3" y="4" width="18" height="16" rx="2" />
			<path d="M15 4v16" />
		</>
	),
	// A frame split by a divider: the swipe compare.
	compare: <path d="M12 2v20M9 5H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h4M15 5h4a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-4" />,
	columns: (
		<>
			<rect x="3" y="4" width="7.5" height="16" rx="1.5" />
			<rect x="13.5" y="4" width="7.5" height="16" rx="1.5" />
		</>
	),
	// Drag either way: the handle between two versions.
	swipe: <path d="m8 8-4 4 4 4M16 8l4 4-4 4M4 12h16" />,
	swap: <path d="M4 8h15l-4-4M20 16H5l4 4" />,
	// Kind glyphs
	// A browser window, so a web page isn't mistaken for source code.
	html: (
		<>
			<rect x="3" y="4" width="18" height="16" rx="2" />
			<path d="M3 9h18M6.5 6.5v.01M9.5 6.5v.01" />
		</>
	),
	markdown: (
		<>
			<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Z" />
			<path d="M9 13h6M9 17h4M14 3v5h5" />
		</>
	),
	image: (
		<>
			<rect x="3" y="4" width="18" height="16" rx="2" />
			<circle cx="9" cy="10" r="2" />
			<path d="m21 16-5-5-9 9" />
		</>
	),
	video: (
		<>
			<rect x="3" y="5" width="13" height="14" rx="2" />
			<path d="m16 10 5-3v10l-5-3" />
		</>
	),
	audio: (
		<>
			<path d="M9 18V5l11-2v13" />
			<circle cx="6" cy="18" r="3" />
			<circle cx="17" cy="16" r="3" />
		</>
	),
	pdf: (
		<>
			<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Z" />
			<path d="M14 3v5h5M9 15h1.5a1.5 1.5 0 0 0 0-3H9v5" />
		</>
	),
	code: <path d="m9 8-5 4 5 4M15 8l5 4-5 4" />,
	text: <path d="M5 6h14M5 10h14M5 14h10M5 18h7" />,
	data: (
		<>
			<ellipse cx="12" cy="6" rx="8" ry="3" />
			<path d="M4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3" />
		</>
	),
};

/** 14 beside small text, 16 in buttons, 20 for navigation and option cards, 28 in empty states and placeholders. */
type IconSize = 14 | 16 | 20 | 28;

export function Icon({ name, size = 16, className }: { name: string; size?: IconSize; className?: string }) {
	return (
		<svg
			className={className}
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			// 1.5px on screen at every size, so icons of different sizes look like one set.
			strokeWidth={(1.5 * 24) / size}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			{PATHS[name] ?? PATHS.file}
		</svg>
	);
}

export const kindIcon = (kind: Kind) => (PATHS[kind] ? kind : "file");

// Avatar (the `picture` claim may 404, so fall back to initials) ---------------

export function Avatar({ name, src, size = 32 }: { name: string; src?: string | null; size?: number }) {
	const [failed, setFailed] = useState(false);
	const initials =
		name
			.split(/[\s@._-]+/)
			.filter(Boolean)
			.slice(0, 2)
			.map((p) => p[0]!.toUpperCase())
			.join("") || "?";
	let hue = 0;
	for (const ch of name) hue = (hue * 31 + ch.charCodeAt(0)) % 360;
	return (
		<span className="avatar" style={{ width: size, height: size, fontSize: size < 40 ? "var(--text-xs)" : "var(--text-xl)", "--hue": hue } as React.CSSProperties}>
			{src && !failed ? (
				<img src={src} alt="" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
			) : (
				<span aria-hidden="true">{initials}</span>
			)}
		</span>
	);
}

// Toasts -------------------------------------------------------------------------

type Toast = { id: number; message: string; tone: "ok" | "error" };
const ToastContext = createContext<(message: string, tone?: Toast["tone"]) => void>(() => {});

export function ToastProvider({ children }: { children: ReactNode }) {
	const [toasts, setToasts] = useState<Toast[]>([]);
	const dismiss = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), []);
	const push = useCallback(
		(message: string, tone: Toast["tone"] = "ok") => {
			const id = Date.now() + Math.random();
			setToasts((t) => [...t, { id, message, tone }]);
			// Errors stay until dismissed or 12s: long enough to read a real message.
			setTimeout(() => dismiss(id), tone === "error" ? 12000 : 2800);
		},
		[dismiss],
	);
	return (
		<ToastContext.Provider value={push}>
			{children}
			<div className="toasts" aria-live="polite">
				{toasts.map((t) => (
					<div key={t.id} className={`toast toast-${t.tone}`} role={t.tone === "error" ? "alert" : "status"}>
						<Icon name={t.tone === "ok" ? "check" : "alert"} size={16} />
						<span>{t.message}</span>
						{t.tone === "error" ? (
							<button type="button" className="toast-close" aria-label="Dismiss" onClick={() => dismiss(t.id)}>
								<Icon name="close" size={14} />
							</button>
						) : null}
					</div>
				))}
			</div>
		</ToastContext.Provider>
	);
}

export const useToast = () => useContext(ToastContext);

// Copy button ----------------------------------------------------------------------

export function CopyButton({
	value,
	label = "Copy",
	className = "btn",
	iconOnly = false,
}: {
	value: string;
	label?: string;
	className?: string;
	iconOnly?: boolean;
}) {
	const [copied, setCopied] = useState(false);
	const toast = useToast();
	return (
		<button
			type="button"
			className={className}
			aria-label={iconOnly ? label : undefined}
			title={iconOnly ? label : undefined}
			onClick={async () => {
				try {
					await navigator.clipboard.writeText(value);
					setCopied(true);
					setTimeout(() => setCopied(false), 1600);
				} catch {
					toast("Couldn't copy to the clipboard", "error");
				}
			}}
		>
			<Icon name={copied ? "check" : "copy"} size={16} />
			{iconOnly ? null : copied ? "Copied" : label}
		</button>
	);
}

// Confirm dialog ---------------------------------------------------------------------

export function ConfirmDialog({
	open,
	title,
	body,
	confirmLabel,
	destructive,
	confirmDisabled,
	onConfirm,
	onClose,
}: {
	open: boolean;
	title: string;
	body: ReactNode;
	confirmLabel: string;
	destructive?: boolean;
	/** E.g. when there turns out to be nothing to confirm. */
	confirmDisabled?: boolean;
	onConfirm: () => Promise<void> | void;
	onClose: () => void;
}) {
	const ref = useRef<HTMLDialogElement>(null);
	const cancelRef = useRef<HTMLButtonElement>(null);
	const confirmRef = useRef<HTMLButtonElement>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	useEffect(() => {
		const d = ref.current;
		if (!d) return;
		if (open && !d.open) {
			setError(null);
			d.showModal();
			// React autoFocus only runs on mount, while the dialog is still closed. Enter on a destructive dialog should be the safe choice.
			(destructive ? cancelRef : confirmRef).current?.focus();
		}
		if (!open && d.open) d.close();
	}, [open]);
	return (
		<dialog ref={ref} className={destructive ? "dialog dialog-danger" : "dialog"} onClose={onClose} onCancel={onClose}>
			{destructive ? (
				<span className="dialog-icon" aria-hidden="true">
					<Icon name="alert" size={20} />
				</span>
			) : null}
			<h2>{title}</h2>
			<div className="dialog-body">{body}</div>
			{/* Shown here rather than as a toast, which would sit behind the backdrop. */}
			{error ? (
				<p className="note note-danger dialog-error" role="alert">
					{error}
				</p>
			) : null}
			<div className="dialog-actions">
				<button ref={cancelRef} type="button" className="btn" onClick={onClose} disabled={busy}>
					Cancel
				</button>
				<button
					type="button"
					className={destructive ? "btn btn-danger" : "btn btn-primary"}
					ref={confirmRef}
					disabled={busy || confirmDisabled}
					onClick={async () => {
						setBusy(true);
						setError(null);
						try {
							await onConfirm();
						} catch (err) {
							setError(err instanceof Error ? err.message : "Something went wrong");
						} finally {
							setBusy(false);
						}
					}}
				>
					{busy ? "Working…" : confirmLabel}
				</button>
			</div>
		</dialog>
	);
}

// Thumbnail ------------------------------------------------------------------------

const IFRAME_KINDS = new Set<Kind>(["html", "markdown", "code", "text", "data"]);

/**
 * Lazily-mounted picture of an artifact for gallery cards: its static thumbnail when the server has one, the file
 * itself for images and video, otherwise the kind icon. `live` allows a live sandboxed iframe as the fallback for
 * pages; that is only used when the server doesn't capture thumbnails (local dev), since dozens of untrusted pages
 * running at once is what thumbnails replace.
 */
export function Thumbnail({ artifact, live = false }: { artifact: Artifact; live?: boolean }) {
	const ref = useRef<HTMLDivElement>(null);
	const [visible, setVisible] = useState(false);
	const [scale, setScale] = useState(0.25);
	const [loaded, setLoaded] = useState(false);
	// A picture that won't load (deleted meanwhile, session ended) falls back like a missing one. Remembered by URL,
	// so a newer picture for the same card is still tried.
	const [broken, setBroken] = useState<string | null>(null);
	const shot = artifact.thumbnail_url && artifact.thumbnail_url !== broken ? artifact.thumbnail_url : null;

	useEffect(() => {
		const el = ref.current;
		if (!el) return;
		const io = new IntersectionObserver(
			([e]) => {
				if (e?.isIntersecting) {
					setVisible(true);
					io.disconnect();
				}
			},
			{ rootMargin: "300px" },
		);
		io.observe(el);
		return () => io.disconnect();
	}, []);

	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		const ro = new ResizeObserver(([e]) => e && setScale(e.contentRect.width / 1280));
		ro.observe(el);
		return () => ro.disconnect();
	}, []);

	const src = artifact.preview_url;
	let content: ReactNode = null;
	if (visible && shot) {
		content = (
			<img
				className="thumb-shot"
				src={shot}
				alt=""
				loading="lazy"
				decoding="async"
				onLoad={() => setLoaded(true)}
				onError={() => setBroken(shot)}
				style={{ opacity: loaded ? 1 : 0 }}
			/>
		);
	} else if (visible && src) {
		if (live && IFRAME_KINDS.has(artifact.kind)) {
			content = (
				<iframe
					src={src}
					title=""
					tabIndex={-1}
					loading="lazy"
					// No allow-same-origin: every thumbnail on the page comes from the one content origin, and frames
					// that share an origin can read each other. Without it each frame is isolated, so a page in one
					// artifact can't reach the signed URL or contents of another.
					sandbox="allow-scripts"
					onLoad={() => setLoaded(true)}
					style={{ transform: `scale(${scale})`, opacity: loaded ? 1 : 0 }}
				/>
			);
		} else if (artifact.kind === "image") {
			content = <img src={src} alt="" loading="lazy" onLoad={() => setLoaded(true)} style={{ opacity: loaded ? 1 : 0 }} />;
		} else if (artifact.kind === "video") {
			content = (
				<video
					src={`${src}#t=0.5`}
					muted
					playsInline
					preload="metadata"
					onLoadedData={() => setLoaded(true)}
					style={{ opacity: loaded ? 1 : 0 }}
				/>
			);
		}
	}
	return (
		<div ref={ref} className={`thumb thumb-${artifact.kind}`} aria-hidden="true">
			<div className="thumb-glyph">
				<Icon name={kindIcon(artifact.kind)} size={28} />
				<span>{artifact.entry.split("/").pop()}</span>
			</div>
			{content}
		</div>
	);
}

// Storage meter ---------------------------------------------------------------------

/** Share of the limit at which the meter turns amber, then red. Uploads start failing at 1. */
const STORAGE_WARN = 0.8;
const STORAGE_FULL = 0.95;

/** "full" is almost full; "over" means nothing more fits (usage can pass the limit if the limit is lowered). */
export type StorageLevel = "ok" | "warn" | "full" | "over";

/** null when the account has no limit. */
export function storageLevel(usage: StorageUsage): StorageLevel | null {
	if (usage.limit_bytes === null) return null;
	const share = usage.used_bytes / usage.limit_bytes;
	return share >= 1 ? "over" : share >= STORAGE_FULL ? "full" : share >= STORAGE_WARN ? "warn" : "ok";
}

/**
 * Used storage against the limit, with trash as its own lighter segment so it's clear how much emptying it would
 * free. Only for accounts with a limit. `decorative` hides it from screen readers where text beside it already
 * says the same, so they don't hear the figures twice.
 */
export function StorageMeter({ usage, limit, decorative }: { usage: StorageUsage; limit: number; decorative?: boolean }) {
	// Over the limit, the bar is all used, still split between live and trash in proportion.
	const scale = Math.max(limit, usage.used_bytes);
	const pct = (n: number) => `${(n / scale) * 100}%`;
	const used = Math.min(usage.used_bytes / limit, 1);
	const level = storageLevel(usage);
	const className = `storage-meter storage-${level === "over" ? "full" : (level ?? "ok")}`;
	const a11y = decorative
		? { "aria-hidden": true }
		: {
				role: "meter",
				"aria-label": "Storage used",
				"aria-valuemin": 0,
				"aria-valuemax": 100,
				"aria-valuenow": Math.round(used * 100),
				"aria-valuetext": `${formatStorage(usage.used_bytes)} of ${formatStorage(limit)} used`,
			};
	return (
		<div className={className} {...a11y}>
			<span className="storage-meter-live" style={{ width: pct(usage.live_bytes) }} />
			<span className="storage-meter-trash" style={{ width: pct(usage.trash_bytes) }} />
		</div>
	);
}
