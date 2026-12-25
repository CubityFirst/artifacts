/**
 * Holds one response that was asked for ahead of need, until the request it was meant for claims it. It is used at
 * most once, and only while it's still what the page wants: otherwise it's dropped, so old data can't show up later.
 */
export function earlyResponse() {
	let held: { path: string; response: Promise<unknown> } | null = null;
	return {
		hold(path: string, response: Promise<unknown>) {
			// A failure is for whoever takes the response. When nobody does, it isn't an error worth reporting.
			response.catch(() => {});
			held = { path, response };
		},
		/** The held response if it's for exactly this path. Either way, nothing is held afterwards. */
		take(path: string): Promise<unknown> | null {
			const match = held?.path === path ? held.response : null;
			held = null;
			return match;
		},
		drop() {
			held = null;
		},
	};
}
