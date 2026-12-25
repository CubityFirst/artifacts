import { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from "react";
import { api, notifyTagsChanged, onTagsChanged, splitTags, type Tag, TAG_MAX_LENGTH, TAGS_PER_ARTIFACT, tagKey } from "./api.ts";
import { ConfirmDialog, Icon, useToast } from "./components.tsx";
import { Link, navigate, useLocation } from "./router.tsx";

/** The account's tags with live counts, shared by the sidebar, the gallery and the tag fields. null until the first load. */
export const TagsContext = createContext<Tag[] | null>(null);
export const useTags = () => useContext(TagsContext);

/**
 * Loads the tags for TagsContext; the Shell calls it once. Refetched on every page change and whenever something
 * calls notifyTagsChanged. A failed refresh keeps the last list rather than blanking it.
 */
export function useLoadTags(pathname: string): Tag[] | null {
	const [tags, setTags] = useState<Tag[] | null>(null);
	const seq = useRef(0);
	const load = useCallback(async () => {
		const n = ++seq.current;
		try {
			const res = await api.tags();
			if (n === seq.current) setTags(res.items);
		} catch {
			// The list is a convenience; the page itself reports real errors.
		}
	}, []);
	useEffect(() => {
		void load();
	}, [load, pathname]);
	useEffect(() => onTagsChanged(() => void load()), [load]);
	return tags;
}

/** Gallery URL filtered to `tag` ("" clears it), keeping the other gallery filters when already on the gallery. */
export function tagHref(tag: string, onGallery: boolean) {
	const next = new URLSearchParams(onGallery ? location.search : "");
	if (tag) next.set("tag", tag);
	else next.delete("tag");
	return `/${next.size ? `?${next}` : ""}`;
}

/** Sidebar list of tags for filtering the gallery, each with a rename/delete button. Hidden when there are none. */
export function SidebarTags({ onGallery }: { onGallery: boolean }) {
	const tags = useTags();
	const { search } = useLocation();
	const toast = useToast();
	const [editing, setEditing] = useState<Tag | null>(null);
	const [name, setName] = useState("");
	const [confirmDelete, setConfirmDelete] = useState(false);
	const current = onGallery ? (search.get("tag") ?? "") : "";
	// Tags whose artifacts are all in trash have nothing to show; keep the active one so it can be cleared.
	const shown = (tags ?? []).filter((t) => t.count > 0 || (current && tagKey(t.name) === tagKey(current)));

	/** Keeps an active filter pointing at the tag after it is renamed, merged or deleted. */
	const follow = (tag: Tag, next: string) => {
		if (onGallery && current && tagKey(current) === tagKey(tag.name)) navigate(tagHref(next, true), { replace: true });
	};

	// Enter in the name field and the Rename button both land here; only one rename may be in flight.
	const renaming = useRef(false);
	const rename = async () => {
		if (!editing || renaming.current) return;
		const next = name.trim().replace(/\s+/g, " ");
		if (!next || next === editing.name) return setEditing(null);
		renaming.current = true;
		try {
			const res = await api.renameTag(editing.id, next);
			toast(res.merged ? `Merged into "${res.tag.name}"` : `Renamed to "${res.tag.name}"`);
			follow(editing, res.tag.name);
			setEditing(null);
			notifyTagsChanged();
		} catch (err) {
			toast(err instanceof Error ? err.message : "Couldn't rename the tag", "error");
		} finally {
			renaming.current = false;
		}
	};

	if (!shown.length) return null;
	return (
		<section className="sidebar-tags" aria-labelledby="sidebar-tags-head">
			<h2 id="sidebar-tags-head" className="sidebar-label">
				Tags
			</h2>
			<ul>
				{shown.map((t) => {
					const active = !!current && tagKey(t.name) === tagKey(current);
					return (
						<li key={t.id} className="tag-row">
							<Link
								href={tagHref(active ? "" : t.name, onGallery)}
								className="nav-item tag-item"
								aria-current={active ? "true" : undefined}
								title={active ? `Showing "${t.name}". Click to show everything.` : t.name}
							>
								<Icon name="tag" size={15} />
								<span className="tag-name">{t.name}</span>
								<span className="tag-count">{t.count}</span>
							</Link>
							<button
								type="button"
								className="icon-btn tag-edit"
								aria-label={`Rename or delete tag ${t.name}`}
								title="Rename or delete"
								onClick={() => {
									setName(t.name);
									setEditing(t);
								}}
							>
								<Icon name="pencil" size={13} />
							</button>
						</li>
					);
				})}
			</ul>

			{/* Stays open under the delete confirmation, so cancelling that comes back here. */}
			<ConfirmDialog
				open={!!editing}
				title="Edit tag"
				confirmLabel="Rename"
				onClose={() => setEditing(null)}
				onConfirm={rename}
				body={
					<div className="stack">
						<label className="field">
							<span>Name</span>
							<input
								className="input"
								value={name}
								maxLength={TAG_MAX_LENGTH}
								onChange={(e) => setName(e.target.value)}
								onKeyDown={(e) => {
									if (e.key === "Enter") {
										e.preventDefault();
										void rename();
									}
								}}
							/>
						</label>
						<p className="hint">Using another tag's name merges the two.</p>
						<div className="subtle-section">
							<button type="button" className="btn btn-sm btn-danger-ghost" onClick={() => setConfirmDelete(true)}>
								<Icon name="trash" size={15} /> Delete tag
							</button>
						</div>
					</div>
				}
			/>
			<ConfirmDialog
				open={!!editing && confirmDelete}
				title={`Delete the tag "${editing?.name}"?`}
				body={`It comes off ${editing?.count === 1 ? "1 artifact" : `${editing?.count ?? 0} artifacts`} (and any in trash). The artifacts themselves stay.`}
				confirmLabel="Delete tag"
				destructive
				onClose={() => setConfirmDelete(false)}
				onConfirm={async () => {
					if (!editing) return;
					try {
						await api.deleteTag(editing.id);
						toast(`Deleted the tag "${editing.name}"`);
						follow(editing, "");
						setConfirmDelete(false);
						setEditing(null);
						notifyTagsChanged();
					} catch (err) {
						toast(err instanceof Error ? err.message : "Couldn't delete the tag", "error");
					}
				}}
			/>
		</section>
	);
}

/**
 * Tag chips with a text box for adding more. Enter or a comma adds what's typed; existing tags are suggested and
 * keep their own spelling when typed in another case.
 */
export function TagInput({
	value,
	onChange,
	suggestions,
	label,
	disabled,
	max = TAGS_PER_ARTIFACT,
	onDraft,
}: {
	value: string[];
	onChange: (next: string[]) => void;
	suggestions: Tag[] | null;
	label: string;
	disabled?: boolean;
	max?: number;
	/** Text typed but not yet turned into a tag, for forms that submit without the field losing focus first. */
	onDraft?: (text: string) => void;
}) {
	const [text, setTextState] = useState("");
	const setText = (next: string) => {
		setTextState(next);
		onDraft?.(next);
	};
	const listId = useId();
	const toast = useToast();
	const add = (raw: string) => {
		const next = [...value];
		for (const typed of splitTags(raw)) {
			if ([...typed].length > TAG_MAX_LENGTH) {
				toast(`Tags can be at most ${TAG_MAX_LENGTH} characters`, "error");
				continue;
			}
			if (next.some((v) => tagKey(v) === tagKey(typed))) continue;
			if (next.length >= max) {
				toast(`At most ${max} tags`, "error");
				break;
			}
			next.push(suggestions?.find((s) => tagKey(s.name) === tagKey(typed))?.name ?? typed);
		}
		if (next.length !== value.length) onChange(next);
	};
	const full = value.length >= max;
	return (
		<div className="tag-input">
			{value.map((t) => (
				<span key={t} className="tag-chip">
					{t}
					<button
						type="button"
						aria-label={`Remove tag ${t}`}
						title="Remove"
						disabled={disabled}
						onClick={() => onChange(value.filter((v) => v !== t))}
					>
						<Icon name="close" size={12} />
					</button>
				</span>
			))}
			<input
				aria-label={label}
				list={listId}
				value={text}
				disabled={disabled || full}
				maxLength={TAG_MAX_LENGTH * 4}
				placeholder={full ? `${max} tags max` : value.length ? "Add another" : "Add a tag"}
				onChange={(e) => {
					const v = e.target.value;
					if (!v.includes(",")) return setText(v);
					// Everything before the last comma is finished; the rest is still being typed.
					const cut = v.lastIndexOf(",");
					add(v.slice(0, cut));
					setText(v.slice(cut + 1).trimStart());
				}}
				onKeyDown={(e) => {
					if (e.key !== "Enter") return;
					e.preventDefault();
					add(text);
					setText("");
				}}
				onBlur={() => {
					if (!text.trim()) return;
					add(text);
					setText("");
				}}
			/>
			<datalist id={listId}>
				{(suggestions ?? [])
					.filter((s) => !value.some((v) => tagKey(v) === tagKey(s.name)))
					.map((s) => (
						<option key={s.id} value={s.name} />
					))}
			</datalist>
		</div>
	);
}
