import { dropEarly, type Kind, loadEarly, type Visibility } from "./api.ts";
import { match } from "./router.tsx";

const GALLERY_PAGE = 48;

/** The gallery's filters, as its URL spells them. */
export function galleryFilters(search: URLSearchParams) {
	return {
		q: search.get("q") ?? "",
		kind: (search.get("kind") ?? "") as Kind | "",
		visibility: (search.get("visibility") ?? "") as Visibility | "",
		tag: search.get("tag") ?? "",
		sort: search.get("sort") ?? "updated",
	};
}

/** What the gallery asks `api.list` for. */
export function galleryQuery({ q, kind, visibility, tag, sort }: ReturnType<typeof galleryFilters>, offset: number) {
	return { q, kind, visibility, tag, sort, limit: GALLERY_PAGE, offset };
}

/** The version an artifact page's ?v= asks for; undefined = the latest. */
export const viewedVersion = (search: URLSearchParams) => Number(search.get("v") || 0) || undefined;

/**
 * Asks for the data of the page in the URL alongside /api/me, instead of after it. Only the gallery and the artifact
 * page; they pick the response up in their first `api.list` / `api.get`.
 */
export function startPageData() {
	const search = new URLSearchParams(location.search);
	// Back from a failed sign-in: there's no session to load anything with.
	if (search.has("auth_error")) return;
	let artifact: Record<string, string> | null;
	try {
		artifact = match("/a/:id", location.pathname);
	} catch {
		return; // A malformed %-escape. Leave it to the page.
	}
	if (artifact) loadEarly.get(artifact.id, viewedVersion(search));
	else if (location.pathname === "/") loadEarly.list(galleryQuery(galleryFilters(search), 0));
	else return;
	// Back or forward before the page has picked it up: that page may never ask, and a later one must not get old data.
	window.addEventListener("popstate", dropEarly, { once: true });
}
