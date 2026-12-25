import { describe, expect, it } from "vitest";
import { earlyResponse } from "../src/client/early.ts";

describe("the dashboard's early page data", () => {
	it("goes to the first request for the same path, once", async () => {
		const early = earlyResponse();
		early.hold("/artifacts?sort=updated", Promise.resolve("list"));
		expect(await early.take("/artifacts?sort=updated")).toBe("list");
		expect(early.take("/artifacts?sort=updated")).toBeNull();
	});

	it("is dropped when the page asks for another path", () => {
		const early = earlyResponse();
		early.hold("/artifacts/abc", Promise.resolve("latest"));
		expect(early.take("/artifacts/abc?version=2")).toBeNull();
		// Not kept for later either: by then it would be old.
		expect(early.take("/artifacts/abc")).toBeNull();
	});

	it("hands a failure to the request that takes it", async () => {
		const early = earlyResponse();
		const notFound = new Error("Not found");
		early.hold("/artifacts/gone", Promise.reject(notFound));
		await expect(early.take("/artifacts/gone")).rejects.toBe(notFound);
	});

	it("can be dropped, and a failure nobody takes stays quiet", async () => {
		const early = earlyResponse();
		// Vitest fails the run on an unhandled rejection, which is what this would be without the swallow.
		early.hold("/artifacts", Promise.reject(new Error("Sign in first")));
		early.drop();
		await new Promise((r) => setTimeout(r, 0));
		expect(early.take("/artifacts")).toBeNull();
	});
});
