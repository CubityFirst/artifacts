import { describe, expect, it } from "vitest";
import { pickPair } from "../src/client/compare.ts";
import { chunkDiff, type DiffLine, diffLines, splitLines } from "../src/client/diff.ts";

/** The two sides a diff describes, rebuilt from its lines. */
function sides(lines: DiffLine[]) {
	return {
		a: lines.filter((l) => l.kind !== "add").map((l) => l.text),
		b: lines.filter((l) => l.kind !== "del").map((l) => l.text),
	};
}

/** Length of the longest common subsequence, by dynamic programming: the reference a minimal diff must match. */
function lcs(a: string[], b: string[]): number {
	let prev = new Array<number>(b.length + 1).fill(0);
	for (const x of a) {
		const next = [0];
		for (let j = 0; j < b.length; j++) next.push(x === b[j] ? prev[j]! + 1 : Math.max(prev[j + 1]!, next[j]!));
		prev = next;
	}
	return prev[b.length]!;
}

/** Small deterministic PRNG, so a failing case can be reproduced. */
function rng(seed: number) {
	return () => {
		seed = (seed * 1103515245 + 12345) & 0x7fffffff;
		return seed / 0x7fffffff;
	};
}

const ok = (r: ReturnType<typeof diffLines>) => {
	if (!r.ok) throw new Error("expected a diff");
	return r;
};

describe("splitLines", () => {
	it("handles every line ending and a final newline", () => {
		expect(splitLines("")).toEqual([]);
		expect(splitLines("a")).toEqual(["a"]);
		expect(splitLines("a\n")).toEqual(["a"]);
		expect(splitLines("a\r\nb\rc\n")).toEqual(["a", "b", "c"]);
		expect(splitLines("a\n\n")).toEqual(["a", ""]);
		expect(splitLines("\n")).toEqual([""]);
	});
});

describe("diffLines", () => {
	it("marks nothing for equal input", () => {
		const r = ok(diffLines(["a", "b"], ["a", "b"]));
		expect(r).toMatchObject({ added: 0, removed: 0, approximate: false });
		expect(r.lines.map((l) => l.kind)).toEqual(["same", "same"]);
	});

	it("handles empty sides", () => {
		expect(ok(diffLines([], [])).lines).toEqual([]);
		expect(ok(diffLines([], ["x", "y"])).lines).toEqual([
			{ kind: "add", text: "x", b: 1 },
			{ kind: "add", text: "y", b: 2 },
		]);
		expect(ok(diffLines(["x"], [])).lines).toEqual([{ kind: "del", text: "x", a: 1 }]);
	});

	it("numbers lines on both sides around a change in the middle", () => {
		const r = ok(diffLines(["a", "b", "c", "d"], ["a", "B", "c", "d", "e"]));
		expect(r.lines).toEqual([
			{ kind: "same", text: "a", a: 1, b: 1 },
			{ kind: "del", text: "b", a: 2 },
			{ kind: "add", text: "B", b: 2 },
			{ kind: "same", text: "c", a: 3, b: 3 },
			{ kind: "same", text: "d", a: 4, b: 4 },
			{ kind: "add", text: "e", b: 5 },
		]);
		expect(r).toMatchObject({ added: 2, removed: 1 });
	});

	it("finds the shortest edit (Myers' paper example)", () => {
		const a = [..."ABCABBA"];
		const b = [..."CBABAC"];
		const r = ok(diffLines(a, b));
		expect(r.added + r.removed).toBe(5);
		expect(sides(r.lines)).toEqual({ a, b });
	});

	it("matches a reference LCS on random inputs, and rebuilds both sides", () => {
		const rand = rng(42);
		const pick = () => "abcde"[Math.floor(rand() * 5)]!;
		for (let i = 0; i < 300; i++) {
			const a = Array.from({ length: Math.floor(rand() * 30) }, pick);
			const b = Array.from({ length: Math.floor(rand() * 30) }, pick);
			const r = ok(diffLines(a, b));
			expect(sides(r.lines)).toEqual({ a, b });
			const same = r.lines.filter((l) => l.kind === "same").length;
			expect(same, `${a.join("")} → ${b.join("")}`).toBe(lcs(a, b));
			// Line numbers count up from 1 on each side.
			expect(r.lines.flatMap((l) => (l.kind === "add" ? [] : [l.a]))).toEqual(a.map((_, j) => j + 1));
			expect(r.lines.flatMap((l) => (l.kind === "del" ? [] : [l.b]))).toEqual(b.map((_, j) => j + 1));
		}
	});

	it("falls back to removed-then-added past the edit cap, still rebuilding both sides", () => {
		const a = Array.from({ length: 100 }, (_, i) => `old ${i}`);
		const b = ["header", ...Array.from({ length: 100 }, (_, i) => `new ${i}`), "footer"];
		const r = ok(diffLines(["top", ...a, "end"], ["top", ...b, "end"], { maxLines: 1000, maxEdits: 20 }));
		expect(r.approximate).toBe(true);
		expect(r).toMatchObject({ removed: 100, added: 102 });
		expect(sides(r.lines)).toEqual({ a: ["top", ...a, "end"], b: ["top", ...b, "end"] });
		expect(r.lines[0]).toEqual({ kind: "same", text: "top", a: 1, b: 1 });
		expect(r.lines.at(-1)).toEqual({ kind: "same", text: "end", a: 102, b: 104 });
	});

	it("gives up on inputs over the line cap, without diffing them", () => {
		const many = Array.from({ length: 11 }, String);
		expect(diffLines(many, ["x"], { maxLines: 10, maxEdits: 100 })).toEqual({ ok: false, reason: "too-many-lines" });
		expect(diffLines(["x"], many, { maxLines: 10, maxEdits: 100 })).toEqual({ ok: false, reason: "too-many-lines" });
	});

	it("stays fast on a large, very different file", () => {
		const rand = rng(7);
		const a = Array.from({ length: 20_000 }, () => String(Math.floor(rand() * 1e6)));
		const b = Array.from({ length: 20_000 }, () => String(Math.floor(rand() * 1e6)));
		const started = Date.now();
		const r = ok(diffLines(a, b));
		expect(r.approximate).toBe(true);
		expect(Date.now() - started).toBeLessThan(3000);
	});

	it("doesn't mistake an empty line for a missing one", () => {
		const r = ok(diffLines(["a", "", "b"], ["a", "b"]));
		expect(r.lines.filter((l) => l.kind !== "same")).toEqual([{ kind: "del", text: "", a: 2 }]);
	});
});

describe("chunkDiff", () => {
	const kinds = (text: string) => text.split("").map((c) => (c === "+" ? "add" : c === "-" ? "del" : "same"));
	const linesOf = (text: string): DiffLine[] =>
		kinds(text).map((kind, i) =>
			kind === "same" ? { kind, text: String(i), a: i + 1, b: i + 1 } : kind === "add" ? { kind, text: String(i), b: i + 1 } : { kind, text: String(i), a: i + 1 },
		);

	it("keeps context around changes and collapses the rest", () => {
		const chunks = chunkDiff(linesOf("..........+.........."), 3);
		expect(chunks.map((c) => [c.kind, c.lines.length])).toEqual([
			["gap", 7],
			["lines", 7],
			["gap", 7],
		]);
	});

	it("doesn't hide a single line behind a button", () => {
		// Context 1: the line between the two changes' context is alone, so it is shown.
		const chunks = chunkDiff(linesOf("+...+"), 1);
		expect(chunks.map((c) => [c.kind, c.lines.length])).toEqual([["lines", 5]]);
	});

	it("covers every line exactly once", () => {
		const lines = linesOf("...+..-.......++.....-...");
		expect(chunkDiff(lines, 2).flatMap((c) => c.lines)).toEqual(lines);
	});

	it("returns one gap for a diff with no changes", () => {
		expect(chunkDiff(linesOf("....."), 3).map((c) => c.kind)).toEqual(["gap"]);
		expect(chunkDiff([], 3)).toEqual([]);
	});
});

describe("pickPair", () => {
	it("compares the chosen version with the one before it, the latest by default", () => {
		expect(pickPair([3, 2, 1])).toEqual([2, 3]);
		expect(pickPair([3, 2, 1], undefined, 2)).toEqual([1, 2]);
	});

	it("compares the first version with the one after it", () => {
		expect(pickPair([3, 2, 1], undefined, 1)).toEqual([1, 2]);
	});

	it("uses both versions asked for, in either order", () => {
		expect(pickPair([5, 4, 3, 2, 1], 1, 5)).toEqual([1, 5]);
		expect(pickPair([5, 4, 3, 2, 1], 5, 1)).toEqual([5, 1]);
	});

	it("ignores versions that don't exist, and a pair of the same version", () => {
		expect(pickPair([3, 2, 1], 9, 8)).toEqual([2, 3]);
		expect(pickPair([3, 2, 1], 2, 2)).toEqual([1, 2]);
	});

	it("needs two versions", () => {
		expect(pickPair([1])).toBeNull();
		expect(pickPair([])).toBeNull();
	});
});
