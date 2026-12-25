import { describe, expect, it } from "vitest";
import { dueOnReturn, RETURN_REFRESH_MS } from "../src/client/refresh.ts";

describe("refreshing storage use on coming back to the dashboard", () => {
	const last = 1_800_000_000_000;

	it("refreshes once for the visibilitychange and focus of one tab switch", () => {
		expect(dueOnReturn(last - 60_000, last)).toBe(true);
		expect(dueOnReturn(last, last)).toBe(false);
		expect(dueOnReturn(last, last + 2)).toBe(false);
	});

	it("refreshes again once the last one is old enough", () => {
		expect(dueOnReturn(last, last + RETURN_REFRESH_MS - 1)).toBe(false);
		expect(dueOnReturn(last, last + RETURN_REFRESH_MS)).toBe(true);
	});

	it("refreshes when nothing has loaded, or the last refresh failed", () => {
		expect(dueOnReturn(null, last)).toBe(true);
	});

	it("doesn't get stuck when the clock is set back", () => {
		expect(dueOnReturn(last, last - 3_600_000)).toBe(true);
	});
});
