import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	api,
	type Artifact,
	formatBytes,
	KIND_LABEL,
	notifyTagsChanged,
	onTagsChanged,
	sourceLabel,
	splitTags,
	type Tag,
	tagKey,
	timeAgo,
	type Visibility,
} from "../api.ts";
import { useStorage } from "../App.tsx";
import { ConfirmDialog, Icon, kindIcon, Thumbnail, useToast } from "../components.tsx";
import { galleryFilters, galleryQuery } from "../pageData.ts";
import { Link, navigate, useLocation } from "../router.tsx";
import { TagInput, tagHref, useTags } from "../tags.tsx";

const SORTS = [
	["updated", "Recently updated"],
	["created", "Recently created"],
	["title", "Title"],
	["size", "Largest"],
] as const;
/** Who-can-open-it views, shown as tabs. The first one is the unfiltered library. */
const VIEWS: { value: Visibility | ""; label: string; hint: string }[] = [
	{ value: "", label: "All", hint: "" },
	{ value: "link", label: "Shared", hint: "Anyone with the link can open these" },
	{ value: "password", label: "Password", hint: "Visitors enter a password first" },
	{ value: "private", label: "Private", hint: "Only you can open these" },
];

export function GalleryPage() {
	const { search } = useLocation();
	const { q, kind, visibility, tag, sort } = galleryFilters(search);
	const toast = useToast();
	const { refresh: refreshStorage } = useStorage();
	const allTags = useTags();

	const [query, setQuery] = useState(q);
	const [data, setData] = useState<Awaited<ReturnType<typeof api.list>> | null>(null);
	const [items, setItems] = useState<Artifact[]>([]);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const [selected, setSelected] = useState<Set<string>>(new Set());
	const [confirm, setConfirm] = useState(false);
	const [confirmShare, setConfirmShare] = useState(false);
	const [tagging, setTagging] = useState(false);
	const [busy, setBusy] = useState(false);
	const bulk = async (run: () => Promise<string>) => {
		setBusy(true);
		try {
			toast(await run());
		} catch (err) {
			toast(err instanceof Error ? err.message : "Couldn't update the selection", "error");
		} finally {
			setBusy(false);
			// After a failure too: part of the selection may already have changed.
			void load(0);
		}
	};
	const share = (visibility: "private" | "link") =>
		bulk(async () => {
			const { updated } = await api.bulkShare([...selected], visibility);
			const skipped = selected.size - updated;
			const done = visibility === "private" ? `Made ${updated} private` : `Shared ${updated} by link`;
			return skipped ? `${done}; ${skipped} no longer in your library` : done;
		});
	const reqId = useRef(0);
	const searchRef = useRef<HTMLInputElement>(null);

	// "/" jumps to search, as in most tools people already use.
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			const t = e.target as HTMLElement;
			if (e.key !== "/" || e.metaKey || e.ctrlKey || t.closest("input, textarea, select, [contenteditable]")) return;
			e.preventDefault();
			searchRef.current?.focus();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, []);

	const setParam = useCallback((key: string, value: string) => {
		const next = new URLSearchParams(location.search);
		if (value) next.set(key, value);
		else next.delete(key);
		navigate(`/${next.size ? `?${next}` : ""}`, { replace: key === "q" });
	}, []);

	// URL → search box, when the URL changes from elsewhere ("Clear filters", back/forward, the nav).
	useEffect(() => {
		setQuery((cur) => (cur.trim() === q ? cur : q));
	}, [q]);

	// Debounced search box → URL
	useEffect(() => {
		if (query === q) return;
		const t = setTimeout(() => setParam("q", query.trim()), 250);
		return () => clearTimeout(t);
	}, [query, q, setParam]);

	const load = useCallback(
		async (offset = 0) => {
			const id = ++reqId.current;
			setLoading(true);
			try {
				const res = await api.list(galleryQuery({ q, kind, visibility, tag, sort }, offset));
				if (id !== reqId.current) return;
				setData(res);
				setItems((prev) => (offset === 0 ? res.items : [...prev, ...res.items]));
				// A fresh first page can drop artifacts (retagged out of the filter, or now past the first page): deselect
				// those, so a later bulk action never reaches ones that aren't on screen.
				if (offset === 0) {
					const shown = new Set(res.items.map((i) => i.id));
					setSelected((s) => ([...s].every((id) => shown.has(id)) ? s : new Set([...s].filter((id) => shown.has(id)))));
				}
				setError(null);
			} catch (err) {
				if (id === reqId.current) setError(err instanceof Error ? err.message : String(err));
			} finally {
				if (id === reqId.current) setLoading(false);
			}
		},
		[q, kind, visibility, tag, sort],
	);

	useEffect(() => {
		setSelected(new Set());
		void load(0);
	}, [load]);

	// Cards show tags, so a rename or delete from the sidebar (or any tag change) reloads the list.
	useEffect(() => onTagsChanged(() => void load(0)), [load]);

	const totals = useMemo(() => {
		const stats = data?.stats ?? [];
		return {
			count: stats.reduce((n, s) => n + s.n, 0),
			bytes: stats.reduce((n, s) => n + (s.bytes ?? 0), 0),
			kinds: stats.sort((a, b) => b.n - a.n),
		};
	}, [data]);

	const toggle = (id: string) =>
		setSelected((s) => {
			const next = new Set(s);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});

	const view = VIEWS.find((v) => v.value === visibility) ?? VIEWS[0];
	const filtered = !!(q || kind || visibility || tag);
	// The tag as the account spells it (the URL may differ in case), and the ones worth offering in the picker.
	const activeTag = tag ? (allTags?.find((t) => tagKey(t.name) === tagKey(tag))?.name ?? tag) : "";
	const pickable = (allTags ?? []).filter((t) => t.count > 0 || t.name === activeTag);
	// A link to a tag that no longer exists still needs an option, or the picker would claim "All tags".
	if (activeTag && !pickable.some((t) => t.name === activeTag)) pickable.unshift({ id: "", name: activeTag, count: 0 });
	const selectedItems = items.filter((i) => selected.has(i.id));
	const selecting = selected.size > 0;
	// A brand-new library has nothing to search, filter or sort: lead with the onboarding instead.
	const emptyLibrary = !!data && !error && totals.count === 0 && !filtered;

	return (
		<div className="page">
			<header className="page-head">
				<div>
					<h1>Artifacts</h1>
					{emptyLibrary ? null : (
						<p className="muted" aria-live="polite">
							{!data
								? " "
								: `${view.hint ? `${view.hint} · ` : ""}${
										filtered
											? `${data.total} of ${totals.count} ${totals.count === 1 ? "artifact" : "artifacts"}`
											: `${totals.count} ${totals.count === 1 ? "artifact" : "artifacts"} · ${formatBytes(totals.bytes)}`
									}`}
						</p>
					)}
				</div>
				<label className="search" hidden={emptyLibrary}>
					<Icon name="search" size={16} />
					<input
						ref={searchRef}
						type="search"
						placeholder="Search titles, descriptions, files"
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						aria-label="Search artifacts"
						aria-keyshortcuts="/"
					/>
					{query ? null : (
						<kbd className="kbd" aria-hidden="true">
							/
						</kbd>
					)}
				</label>
			</header>

			<div
				className="tabs tabs-inline gallery-tabs"
				role="tablist"
				aria-label="Filter by who can open it"
				hidden={emptyLibrary}
				onKeyDown={(e) => {
					const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
					if (!step) return;
					e.preventDefault();
					const tabs = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
					const next = tabs[(VIEWS.indexOf(view) + step + tabs.length) % tabs.length];
					next.focus();
					next.click();
				}}
			>
				{VIEWS.map((v) => (
					<button
						key={v.value}
						type="button"
						role="tab"
						aria-selected={v === view}
						tabIndex={v === view ? 0 : -1}
						onClick={() => setParam("visibility", v.value)}
					>
						{v.label}
					</button>
				))}
			</div>

			<div className="toolbar" hidden={emptyLibrary}>
				<div className="toolbar-filters">
					{activeTag ? (
						<span className="active-tag">
							<Icon name="tag" size={14} />
							<span>
								Tagged <strong>{activeTag}</strong>
							</span>
							<button
								type="button"
								className="icon-btn"
								aria-label={`Stop filtering by ${activeTag}`}
								title="Show all tags"
								onClick={() => setParam("tag", "")}
							>
								<Icon name="close" size={14} />
							</button>
						</span>
					) : null}
					<div className="chips" role="group" aria-label="Filter by type">
						<button type="button" className="chip" aria-pressed={!kind} onClick={() => setParam("kind", "")}>
							All types
						</button>
						{totals.kinds.map((s) => (
							<button
								type="button"
								key={s.kind}
								className="chip"
								aria-pressed={kind === s.kind}
								onClick={() => setParam("kind", kind === s.kind ? "" : s.kind)}
							>
								<Icon name={kindIcon(s.kind)} size={14} />
								{KIND_LABEL[s.kind]}
								<span className="chip-count">{s.n}</span>
							</button>
						))}
					</div>
				</div>
				{/* The sidebar lists tags on wide screens; when it's a rail or a top bar, pick one here. */}
				{pickable.length ? (
					<select
						className="select tag-select"
						value={activeTag}
						onChange={(e) => setParam("tag", e.target.value)}
						aria-label="Filter by tag"
					>
						<option value="">All tags</option>
						{pickable.map((t) => (
							<option key={t.id || t.name} value={t.name}>
								{t.name} ({t.count})
							</option>
						))}
					</select>
				) : null}
				<select className="select" value={sort} onChange={(e) => setParam("sort", e.target.value === "updated" ? "" : e.target.value)} aria-label="Sort">
					{SORTS.map(([v, label]) => (
						<option key={v} value={v}>
							{label}
						</option>
					))}
				</select>
			</div>

			{selecting ? (
				<div className="selection-bar" role="region" aria-label="Selection">
					<strong>{selected.size} selected</strong>
					{selected.size < items.length ? (
						<button type="button" className="btn" onClick={() => setSelected(new Set(items.map((i) => i.id)))}>
							{data && data.total > items.length ? `Select the ${items.length} shown` : `Select all ${items.length}`}
						</button>
					) : (
						<span className="muted">All {items.length} shown are selected</span>
					)}
					<span className="grow" />
					<button type="button" className="btn" disabled={busy} onClick={() => setTagging(true)}>
						<Icon name="tag" size={16} /> Tags
					</button>
					<button type="button" className="btn" disabled={busy} onClick={() => setConfirmShare(true)}>
						<Icon name="globe" size={16} /> Share by link
					</button>
					<button
						type="button"
						className="btn"
						disabled={busy}
						onClick={() => share("private")}
					>
						<Icon name="lock" size={16} /> Make private
					</button>
					<button type="button" className="btn btn-danger-ghost" onClick={() => setConfirm(true)}>
						<Icon name="trash" size={16} /> Move to trash
					</button>
					<button type="button" className="icon-btn" aria-label="Clear selection" onClick={() => setSelected(new Set())}>
						<Icon name="close" />
					</button>
				</div>
			) : null}

			{error ? (
				<div className="empty">
					<h2>Couldn't load artifacts</h2>
					<p>{error}</p>
					<button type="button" className="btn" onClick={() => load(0)}>
						Try again
					</button>
				</div>
			) : !loading && items.length === 0 ? (
				<EmptyState filtered={filtered} />
			) : (
				<ul className="grid" aria-busy={loading}>
					{items.map((a) => (
						<li key={a.id} className={`card${selected.has(a.id) ? " is-selected" : ""}`}>
							<Link href={`/a/${a.id}`} className="card-link" aria-label={a.title} />
							<Thumbnail artifact={a} live={data?.thumbnails === false} />
							<CardStatus artifact={a} />
							<label className="card-check" title="Select">
								<input
									type="checkbox"
									checked={selected.has(a.id)}
									onChange={() => toggle(a.id)}
									aria-label={`Select ${a.title}`}
								/>
							</label>
							<div className="card-body">
								<h3 title={a.title}>{a.title}</h3>
								<div className="card-meta">
									<span className="kind-tag">
										<Icon name={kindIcon(a.kind)} size={14} />
										{KIND_LABEL[a.kind]}
									</span>
									{a.delete_on_expiry && a.expires_at ? (
										<span className="muted" title="Temporary: moves to trash when its link expires">
											{a.expired ? "Trash pending" : `Trash ${timeAgo(a.expires_at)}`}
										</span>
									) : (
										<span className="muted">{timeAgo(a.updated_at)}</span>
									)}
								</div>
								{a.tags.length ? (
									// Mouse shortcuts to the filter the sidebar offers, so they stay out of the tab order.
									<div className="card-tags">
										{a.tags.slice(0, 3).map((t) => (
											<Link key={t} href={tagHref(t, true)} className="card-tag" tabIndex={-1} title={`Show artifacts tagged "${t}"`}>
												{t}
											</Link>
										))}
										{a.tags.length > 3 ? (
											<span className="card-tag card-tag-more" title={a.tags.slice(3).join(", ")}>
												+{a.tags.length - 3}
											</span>
										) : null}
									</div>
								) : null}
								{a.source || a.model ? (
									<div className="card-source muted" title={[sourceLabel(a.source), a.model].filter(Boolean).join(" · ")}>
										{[a.model, sourceLabel(a.source)].filter(Boolean).join(" · ")}
									</div>
								) : null}
							</div>
						</li>
					))}
					{loading && items.length === 0
						? Array.from({ length: 8 }, (_, i) => (
								<li key={`s${i}`} className="card card-skeleton">
									<div className="thumb" />
									<div className="card-body">
										<div className="sk sk-title" />
										<div className="sk sk-meta" />
									</div>
								</li>
							))
						: null}
				</ul>
			)}

			{data && items.length < data.total ? (
				<div className="load-more">
					<button type="button" className="btn" disabled={loading} onClick={() => load(items.length)}>
						{loading ? "Loading…" : `Load more (${data.total - items.length})`}
					</button>
				</div>
			) : null}

			<ConfirmDialog
				open={confirmShare}
				title={`Share ${selected.size} ${selected.size === 1 ? "artifact" : "artifacts"} by link?`}
				body="Anyone with the link can open each one, no sign-in needed. Password-protected ones lose their password; expiry dates stay as they are."
				confirmLabel="Share by link"
				onClose={() => setConfirmShare(false)}
				onConfirm={async () => {
					setConfirmShare(false);
					await share("link");
				}}
			/>
			<ConfirmDialog
				open={confirm}
				title={`Move ${selected.size} ${selected.size === 1 ? "artifact" : "artifacts"} to trash?`}
				body="Their links stop working right away. You can restore them from Trash for 30 days; they come back private."
				confirmLabel="Move to trash"
				destructive
				onClose={() => setConfirm(false)}
				onConfirm={async () => {
					const res = await api.bulkDelete([...selected]);
					toast(`Moved ${res.deleted.length} to trash`);
					setConfirm(false);
					setSelected(new Set());
					// The total stays the same, but the sidebar meter shows the trash share separately.
					refreshStorage();
					// Trashed artifacts stop counting toward their tags; this also reloads the list.
					notifyTagsChanged();
				}}
			/>
			<BulkTagsDialog open={tagging} items={selectedItems} suggestions={allTags} onClose={() => setTagging(false)} />
		</div>
	);
}

/** Adds tags to every selected artifact and/or takes chosen tags off them, in one request. */
function BulkTagsDialog({
	open,
	items,
	suggestions,
	onClose,
}: {
	open: boolean;
	items: Artifact[];
	suggestions: Tag[] | null;
	onClose: () => void;
}) {
	const toast = useToast();
	const [add, setAdd] = useState<string[]>([]);
	const [remove, setRemove] = useState<Set<string>>(new Set());
	// What's typed in the Add field but not yet a chip: Apply includes it, since some browsers (Safari) don't blur
	// the field when a button is clicked.
	const draft = useRef("");
	useEffect(() => {
		if (!open) return;
		setAdd([]);
		setRemove(new Set());
		draft.current = "";
	}, [open]);
	// Tags already on the selection, keyed case-insensitively, with how many of the selected artifacts carry each.
	const present = new Map<string, { name: string; n: number }>();
	for (const a of items) {
		for (const t of a.tags) {
			const entry = present.get(tagKey(t)) ?? { name: t, n: 0 };
			entry.n++;
			present.set(tagKey(t), entry);
		}
	}
	const onSelection = [...present.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
	const count = items.length;
	return (
		<ConfirmDialog
			open={open}
			title={`Tags for ${count} ${count === 1 ? "artifact" : "artifacts"}`}
			confirmLabel="Apply"
			onClose={onClose}
			onConfirm={async () => {
				const removeNames = onSelection.filter(([k]) => remove.has(k)).map(([, v]) => v.name);
				const adding = [...add];
				for (const t of splitTags(draft.current)) if (!adding.some((a) => tagKey(a) === tagKey(t))) adding.push(t);
				if (!adding.length && !removeNames.length) return onClose();
				try {
					const res = await api.bulkTags(
						items.map((i) => i.id),
						{ add: adding, remove: removeNames },
					);
					toast(`Updated tags on ${res.updated} ${res.updated === 1 ? "artifact" : "artifacts"}`);
					onClose();
					notifyTagsChanged();
				} catch (err) {
					toast(err instanceof Error ? err.message : "Couldn't update tags", "error");
				}
			}}
			body={
				<div className="stack">
					<div className="field">
						<span>Add to all of them</span>
						<TagInput
							value={add}
							onChange={setAdd}
							onDraft={(t) => (draft.current = t)}
							suggestions={suggestions}
							label="Tags to add"
						/>
					</div>
					{onSelection.length ? (
						<fieldset className="tag-remove">
							<legend>Remove</legend>
							{onSelection.map(([key, { name, n }]) => (
								<label key={key} className="check-row">
									<input
										type="checkbox"
										checked={remove.has(key)}
										onChange={(e) =>
											setRemove((s) => {
												const next = new Set(s);
												if (e.target.checked) next.add(key);
												else next.delete(key);
												return next;
											})
										}
									/>
									<span>
										{name}
										<span className="muted">
											On {n} of {count}
										</span>
									</span>
								</label>
							))}
						</fieldset>
					) : null}
				</div>
			}
		/>
	);
}

export function VisibilityBadge({ artifact }: { artifact: Pick<Artifact, "visibility" | "expired"> }) {
	if (artifact.visibility === "private") return null;
	const expired = artifact.expired;
	return (
		<span className={`vis vis-${expired ? "expired" : artifact.visibility}`}>
			<Icon name={artifact.visibility === "password" ? "key" : "globe"} size={14} />
			{expired ? "Expired" : artifact.visibility === "password" ? "Password" : "Shared"}
		</span>
	);
}

/** Who can open it, pinned to the thumbnail corner so every card states it, private included. */
function CardStatus({ artifact: a }: { artifact: Artifact }) {
	const state = a.expired && a.visibility !== "private" ? "expired" : a.visibility;
	const label = { private: "Private", link: "Shared", password: "Password", expired: "Expired" }[state];
	const icon = a.visibility === "private" ? "lock" : a.visibility === "password" ? "key" : "globe";
	return (
		<span className={`card-status card-status-${state}`} title={label}>
			<Icon name={icon} size={14} />
			{state === "private" ? <span className="sr-only">{label}</span> : label}
		</span>
	);
}

function EmptyState({ filtered }: { filtered: boolean }) {
	if (filtered) {
		return (
			<div className="empty">
				<h2>No matches</h2>
				<p>Try a different search or filter.</p>
				<Link href="/" className="btn">
					Clear filters
				</Link>
			</div>
		);
	}
	return (
		<div className="empty empty-onboard">
			<Icon name="plug" size={28} />
			<h2>Publish your first artifact</h2>
			<ol className="onboard-steps">
				<li>
					<strong>Create an access token</strong>
					<span>One per assistant or machine, so you can revoke them separately.</span>
				</li>
				<li>
					<strong>Paste the setup snippet</strong>
					<span>Claude Code, Codex, Cursor, Gemini CLI, VS Code or any MCP client.</span>
				</li>
				<li>
					<strong>Ask it to publish something</strong>
					<span>“Publish this chart as an artifact and share it by link.”</span>
				</li>
			</ol>
			<Link href="/settings" className="btn btn-primary">
				Connect an assistant
			</Link>
		</div>
	);
}
