import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, api, formatStorage, type Me, type StorageUsage } from "./api.ts";
import { Avatar, Icon, StorageMeter, storageLevel } from "./components.tsx";
import { AdminPage } from "./pages/Admin.tsx";
import { ComparePage } from "./pages/Compare.tsx";
import { DetailPage } from "./pages/Detail.tsx";
import { GalleryPage } from "./pages/Gallery.tsx";
import { SettingsPage } from "./pages/Settings.tsx";
import { TrashPage } from "./pages/Trash.tsx";
import { dueOnReturn } from "./refresh.ts";
import { Link, match, useLocation } from "./router.tsx";
import { SidebarTags, TagsContext, useLoadTags } from "./tags.tsx";

const MeContext = createContext<Me | null>(null);
export const useMe = () => useContext(MeContext)!;

/** The account's storage use, shared by the sidebar and Settings. null until the first load. */
const StorageContext = createContext<{ usage: StorageUsage | null; failed: boolean; refresh: () => void }>({
	usage: null,
	failed: false,
	refresh: () => {},
});
export const useStorage = () => useContext(StorageContext);

export function App() {
	const [me, setMe] = useState<Me | null | undefined>(undefined);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		api
			.me()
			.then(setMe)
			.catch((err) => {
				if (err instanceof ApiError && err.status === 401) setMe(null);
				else setError(err instanceof Error ? err.message : String(err));
			});
	}, []);

	if (error)
		return (
			<Splash
				title="Can't reach Artifacts"
				detail="Check your connection, then try again. If it keeps happening, the service may be down."
				retry
			/>
		);
	if (me === undefined) return <Splash />;
	if (me === null) return <SignIn />;
	return (
		<MeContext.Provider value={me}>
			<Shell />
		</MeContext.Provider>
	);
}

function Splash({ title, detail, retry }: { title?: string; detail?: string; retry?: boolean }) {
	return (
		<div className="splash" role={title ? "alert" : undefined} aria-busy={title ? undefined : true}>
			<img src="/icon.svg" alt="" width={40} height={40} />
			{title ? <h1>{title}</h1> : null}
			{detail ? <p>{detail}</p> : null}
			{retry ? (
				<button type="button" className="btn btn-primary" onClick={() => location.reload()}>
					Try again
				</button>
			) : null}
		</div>
	);
}

/**
 * ?auth_error carries a short code: the provider's, or one of ours. Only these messages are ever shown, so a
 * crafted link can't put its own words on the sign-in page.
 */
const AUTH_ERRORS: Record<string, string> = {
	flow_expired: "The sign-in took too long, or was started in another tab. Try again.",
	not_verified: "The answer from cubityfir.st couldn't be verified. Try again.",
	access_denied: "Sign-in was cancelled, or this account isn't allowed in.",
	login_required: "Your cubityfir.st session ended. Sign in again.",
	consent_required: "Sign-in needs your approval on cubityfir.st. Try again.",
	server_error: "cubityfir.st had a problem signing you in. Try again in a moment.",
	temporarily_unavailable: "cubityfir.st is busy right now. Try again in a moment.",
};

function SignIn() {
	const { pathname, search } = useLocation();
	const authError = search.get("auth_error");
	const returnTo = pathname === "/" ? "/" : pathname + (search.size ? `?${search}` : "");
	return (
		<main className="signin">
			<div className="signin-card">
				<img src="/icon.svg" alt="" width={48} height={48} />
				<h1>Artifacts</h1>
				<p>Publish pages, documents and media from any AI assistant, then browse, share and manage them in one place.</p>
				{authError ? (
					<p className="signin-error" role="alert">
						<strong>Couldn't sign you in.</strong> {Object.hasOwn(AUTH_ERRORS, authError) ? AUTH_ERRORS[authError] : "Something went wrong along the way. Try again."}
					</p>
				) : null}
				<a className="btn btn-primary btn-lg" href={`/auth/login?return_to=${encodeURIComponent(returnTo)}`}>
					{authError ? "Try again" : "Sign in with cubityfir.st"}
				</a>
			</div>
		</main>
	);
}

function Shell() {
	const me = useMe();
	const { pathname } = useLocation();
	const name = me.user.name || me.user.email || "Account";
	// The compare view gets the artifact page's roomy layout too.
	const onDetail = match("/a/:id", pathname) !== null || match("/a/:id/compare", pathname) !== null;
	const [collapsed, toggleSidebar] = useSidebarCollapsed(onDetail);
	const storage = useStorageUsage(pathname);
	const tags = useLoadTags(pathname);

	let page: React.ReactNode;
	let params: Record<string, string> | null;
	if ((params = match("/a/:id", pathname))) page = <DetailPage key={params.id} id={params.id} />;
	else if ((params = match("/a/:id/compare", pathname))) page = <ComparePage key={params.id} id={params.id} />;
	else if (pathname === "/settings") page = <SettingsPage />;
	else if (pathname === "/trash") page = <TrashPage />;
	else if (pathname === "/admin" && me.user.is_admin) page = <AdminPage />;
	else page = <GalleryPage />;

	const onGallery = !pathname.startsWith("/a/") && !["/settings", "/admin", "/trash"].includes(pathname);
	const nav = [
		{ href: "/", label: "Artifacts", icon: "grid", active: onGallery },
		{ href: "/trash", label: "Trash", icon: "trash", active: pathname === "/trash" },
	];

	return (
		<StorageContext.Provider value={storage}>
			<TagsContext.Provider value={tags}>
				<div className={collapsed ? "shell collapsed" : "shell"}>
					<aside className="sidebar" id="sidebar">
						<div className="sidebar-head">
							<Link href="/" className="brand" title={collapsed ? "Artifacts" : undefined}>
								<img src="/icon.svg" alt="" width={26} height={26} />
								<span>Artifacts</span>
							</Link>
							<button
								type="button"
								className="icon-btn sidebar-toggle"
								aria-controls="sidebar"
								aria-expanded={!collapsed}
								aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
								title={`${collapsed ? "Expand" : "Collapse"} sidebar ([)`}
								onClick={toggleSidebar}
							>
								<Icon name="sidebar" size={20} />
							</button>
						</div>
						<nav aria-label="Main">
							{nav.map((n) => (
								<Link
									key={n.href}
									href={n.href}
									className="nav-item"
									aria-current={n.active ? "page" : undefined}
									title={collapsed ? n.label : undefined}
								>
									<Icon name={n.icon} size={20} />
									<span>{n.label}</span>
								</Link>
							))}
							<div className="nav-sep" />
							<Link
								href="/settings"
								className="nav-item"
								aria-current={pathname === "/settings" ? "page" : undefined}
								title={collapsed ? "Connect & settings" : undefined}
							>
								<Icon name="plug" size={20} />
								<span>Connect &amp; settings</span>
							</Link>
							{me.user.is_admin ? (
								<Link
									href="/admin"
									className="nav-item"
									aria-current={pathname === "/admin" ? "page" : undefined}
									title={collapsed ? "Admin" : undefined}
								>
									<Icon name="shield" size={20} />
									<span>Admin</span>
								</Link>
							) : null}
						</nav>
						<SidebarTags onGallery={onGallery} />
						{storage.usage ? <SidebarStorage usage={storage.usage} /> : null}
						<div className="sidebar-user">
							<span className="sidebar-avatar" title={collapsed ? name : undefined}>
								<Avatar name={name} src={me.user.picture} size={30} />
							</span>
							<div className="sidebar-user-text">
								<strong>{me.user.name || me.user.email}</strong>
								{me.user.name && me.user.email ? <span>{me.user.email}</span> : null}
							</div>
							<button
								type="button"
								className="icon-btn"
								aria-label="Sign out"
								title="Sign out"
								onClick={async () => {
									window.location.href = await api.logout();
								}}
							>
								<Icon name="logout" size={20} />
							</button>
						</div>
					</aside>
					<div className="main">{page}</div>
				</div>
			</TagsContext.Provider>
		</StorageContext.Provider>
	);
}

/** Sidebar labels. Short, so they fit beside "9.8 GB of 10 GB" in the sidebar's width. */
const SIDEBAR_STORAGE_LABEL = { ok: "Storage", warn: "Filling up", full: "Almost full", over: "Storage full" };

/** A compact usage line above the account, so the limit isn't a surprise. Links to the details in Settings. */
function SidebarStorage({ usage }: { usage: StorageUsage }) {
	const limit = usage.limit_bytes;
	const level = storageLevel(usage);
	return (
		<Link href="/settings" className={`sidebar-storage storage-${level === "over" ? "full" : (level ?? "ok")}`}>
			<span className="sidebar-storage-text">
				<span>{SIDEBAR_STORAGE_LABEL[level ?? "ok"]}</span>
				<span className="muted">
					{limit === null ? `${formatStorage(usage.used_bytes)} used` : `${formatStorage(usage.used_bytes)} of ${formatStorage(limit)}`}
				</span>
			</span>
			{limit === null ? null : <StorageMeter usage={usage} limit={limit} decorative />}
		</Link>
	);
}

/**
 * Loads storage use, and loads it again on every page change and on coming back to the dashboard (unless it was
 * just refreshed): uploads from assistants and scripts happen outside it. Pages that free space call `refresh`
 * themselves, which always loads.
 */
function useStorageUsage(pathname: string) {
	const [usage, setUsage] = useState<StorageUsage | null>(null);
	const [failed, setFailed] = useState(false);
	const latest = useRef(0);
	const refreshedAt = useRef<number | null>(null);
	const refresh = useCallback(() => {
		const call = ++latest.current;
		refreshedAt.current = Date.now();
		// Ignore answers that arrive out of order. A failed refresh keeps the last known figures; `failed` lets
		// Settings say so instead of loading forever when there are none.
		api.storage().then(
			(u) => {
				if (call !== latest.current) return;
				setUsage(u);
				setFailed(false);
			},
			() => {
				if (call !== latest.current) return;
				setFailed(true);
				// Let the next return to the dashboard try again right away.
				refreshedAt.current = null;
			},
		);
	}, []);
	useEffect(refresh, [pathname, refresh]);
	useEffect(() => {
		// Switching to this tab usually fires both, about 2 ms apart. Coming back from another app while the tab stayed
		// visible only fires focus, and so does every click from the preview's iframe back into the dashboard.
		const onReturn = () => {
			if (document.visibilityState === "visible" && dueOnReturn(refreshedAt.current, Date.now())) refresh();
		};
		document.addEventListener("visibilitychange", onReturn);
		window.addEventListener("focus", onReturn);
		return () => {
			document.removeEventListener("visibilitychange", onReturn);
			window.removeEventListener("focus", onReturn);
		};
	}, [refresh]);
	return useMemo(() => ({ usage, failed, refresh }), [usage, failed, refresh]);
}

// The artifact page defaults to the icon rail so the preview gets the room; other pages default to the full
// sidebar. Each remembers its own choice.
const SIDEBAR_KEYS = { main: "artifacts:sidebar-collapsed", detail: "artifacts:sidebar-collapsed:detail" };

function readFlag(key: string, fallback: boolean) {
	try {
		const v = localStorage.getItem(key);
		return v === null ? fallback : v === "1";
	} catch {
		return fallback;
	}
}

/** Collapsed state of the desktop sidebar, toggled by the button or "[" outside text fields. */
function useSidebarCollapsed(onDetail: boolean): [boolean, () => void] {
	const [state, setState] = useState(() => ({
		main: readFlag(SIDEBAR_KEYS.main, false),
		detail: readFlag(SIDEBAR_KEYS.detail, true),
	}));
	const which: keyof typeof SIDEBAR_KEYS = onDetail ? "detail" : "main";
	const whichRef = useRef(which);
	whichRef.current = which;
	const toggle = useCallback(() => {
		const w = whichRef.current;
		setState((s) => {
			const next = { ...s, [w]: !s[w] };
			try {
				localStorage.setItem(SIDEBAR_KEYS[w], next[w] ? "1" : "0");
			} catch {}
			return next;
		});
	}, []);
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "[" || e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
			const t = e.target as HTMLElement | null;
			if (t?.closest("input, textarea, select, [contenteditable=''], [contenteditable='true']")) return;
			e.preventDefault();
			toggle();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [toggle]);
	return [state[which], toggle];
}
