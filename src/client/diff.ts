/**
 * Line diff for the compare view: Myers' O((N+M)·D) algorithm, after trimming the lines both sides share at the
 * start and end. It runs on the main thread, so its work is capped: past `maxLines` it gives up, and past `maxEdits`
 * it shows the differing middle as removed-then-added instead of searching for the shortest edit.
 */

export type DiffLine =
	| { kind: "same"; text: string; a: number; b: number }
	| { kind: "del"; text: string; a: number }
	| { kind: "add"; text: string; b: number };

export type DiffResult =
	| {
			ok: true;
			lines: DiffLine[];
			added: number;
			removed: number;
			/** The middle was too different to diff within the cap, so it is shown as all removed, then all added. */
			approximate: boolean;
	  }
	| { ok: false; reason: "too-many-lines" };

export const DIFF_LIMITS = {
	/** Lines per side. Rendering and line splitting stay cheap below this. */
	maxLines: 50_000,
	/** Edits Myers may search for; time is O((N+M)·D) and the trace O(D²). */
	maxEdits: 1_000,
};

/** Splits on any line ending. A final newline ends the last line rather than starting an empty one. */
export function splitLines(text: string): string[] {
	if (text === "") return [];
	const lines = text.split(/\r\n|\r|\n/);
	if (lines[lines.length - 1] === "") lines.pop();
	return lines;
}

export function diffLines(a: string[], b: string[], limits = DIFF_LIMITS): DiffResult {
	if (a.length > limits.maxLines || b.length > limits.maxLines) return { ok: false, reason: "too-many-lines" };

	let start = 0;
	while (start < a.length && start < b.length && a[start] === b[start]) start++;
	let endA = a.length;
	let endB = b.length;
	while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
		endA--;
		endB--;
	}

	const lines: DiffLine[] = [];
	for (let i = 0; i < start; i++) lines.push({ kind: "same", text: a[i]!, a: i + 1, b: i + 1 });

	// Compare small integers instead of strings in the inner loop.
	const ids = new Map<string, number>();
	const intern = (s: string) => {
		let id = ids.get(s);
		if (id === undefined) ids.set(s, (id = ids.size));
		return id;
	};
	const A = Int32Array.from(a.slice(start, endA), intern);
	const B = Int32Array.from(b.slice(start, endB), intern);
	const middle = myers(A, B, limits.maxEdits);
	let approximate = false;
	if (middle) {
		for (const op of middle) {
			if (op.kind === "same") lines.push({ kind: "same", text: a[start + op.a]!, a: start + op.a + 1, b: start + op.b + 1 });
			else if (op.kind === "del") lines.push({ kind: "del", text: a[start + op.a]!, a: start + op.a + 1 });
			else lines.push({ kind: "add", text: b[start + op.b]!, b: start + op.b + 1 });
		}
	} else {
		approximate = true;
		for (let i = start; i < endA; i++) lines.push({ kind: "del", text: a[i]!, a: i + 1 });
		for (let j = start; j < endB; j++) lines.push({ kind: "add", text: b[j]!, b: j + 1 });
	}

	for (let i = endA, j = endB; i < a.length; i++, j++) lines.push({ kind: "same", text: a[i]!, a: i + 1, b: j + 1 });

	let added = 0;
	let removed = 0;
	for (const l of lines) {
		if (l.kind === "add") added++;
		else if (l.kind === "del") removed++;
	}
	return { ok: true, lines, added, removed, approximate };
}

type Op = { kind: "same"; a: number; b: number } | { kind: "del"; a: number } | { kind: "add"; b: number };

/** Shortest edit script from A to B, or null if it needs more than `maxEdits` edits. Indexes are 0-based. */
function myers(A: Int32Array, B: Int32Array, maxEdits: number): Op[] | null {
	const n = A.length;
	const m = B.length;
	if (n === 0 && m === 0) return [];
	if (n === 0) return Array.from({ length: m }, (_, b) => ({ kind: "add", b }));
	if (m === 0) return Array.from({ length: n }, (_, a) => ({ kind: "del", a }));

	const limit = Math.min(n + m, maxEdits);
	const offset = limit + 1;
	// v[offset + k]: furthest x reached on diagonal k. trace[d] keeps v for k in [-d, d] after step d.
	const v = new Int32Array(2 * offset + 1);
	const trace: Int32Array[] = [];
	for (let d = 0; d <= limit; d++) {
		for (let k = -d; k <= d; k += 2) {
			let x = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!) ? v[offset + k + 1]! : v[offset + k - 1]! + 1;
			let y = x - k;
			while (x < n && y < m && A[x] === B[y]) {
				x++;
				y++;
			}
			v[offset + k] = x;
			if (x >= n && y >= m) {
				trace.push(v.slice(offset - d, offset + d + 1));
				return backtrack(trace, n, m);
			}
		}
		trace.push(v.slice(offset - d, offset + d + 1));
	}
	return null;
}

function backtrack(trace: Int32Array[], n: number, m: number): Op[] {
	const ops: Op[] = [];
	let x = n;
	let y = m;
	for (let d = trace.length - 1; d > 0; d--) {
		const prev = trace[d - 1]!;
		// prev holds k in [-(d-1), d-1], so index = k + d - 1.
		const at = (k: number) => prev[k + d - 1]!;
		const k = x - y;
		const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
		const prevX = at(prevK);
		const prevY = prevX - prevK;
		while (x > prevX && y > prevY) {
			x--;
			y--;
			ops.push({ kind: "same", a: x, b: y });
		}
		if (prevK === k + 1) ops.push({ kind: "add", b: --y });
		else ops.push({ kind: "del", a: --x });
	}
	while (x > 0 && y > 0) {
		x--;
		y--;
		ops.push({ kind: "same", a: x, b: y });
	}
	return ops.reverse();
}

export type DiffChunk =
	| { kind: "lines"; lines: DiffLine[] }
	/** Unchanged lines away from any change, collapsed until the reader expands them. */
	| { kind: "gap"; lines: DiffLine[] };

/** Groups a diff into changes with `context` unchanged lines around each, and gaps of the rest. */
export function chunkDiff(lines: DiffLine[], context = 3): DiffChunk[] {
	const keep = new Uint8Array(lines.length);
	lines.forEach((l, i) => {
		if (l.kind === "same") return;
		for (let j = Math.max(0, i - context); j <= Math.min(lines.length - 1, i + context); j++) keep[j] = 1;
	});
	const chunks: DiffChunk[] = [];
	for (let i = 0; i < lines.length; ) {
		let j = i;
		while (j < lines.length && keep[j] === keep[i]) j++;
		// Hiding one line behind a button costs more than showing it.
		const kind = keep[i] || j - i === 1 ? "lines" : "gap";
		const last = chunks[chunks.length - 1];
		if (kind === "lines" && last?.kind === "lines") last.lines = last.lines.concat(lines.slice(i, j));
		else chunks.push({ kind, lines: lines.slice(i, j) });
		i = j;
	}
	return chunks;
}
