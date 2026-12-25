/** Coming back to the dashboard refreshes storage use at most this often. */
export const RETURN_REFRESH_MS = 10_000;

/**
 * Whether coming back to the dashboard should refresh, given when the last refresh started (null: none, or it
 * failed). Wall-clock times, so time asleep counts; if the clock was set back, refresh rather than wait it out.
 */
export function dueOnReturn(last: number | null, now: number): boolean {
	return last === null || now < last || now - last >= RETURN_REFRESH_MS;
}
