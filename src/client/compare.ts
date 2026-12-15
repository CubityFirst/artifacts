/**
 * Which two versions the compare view opens with: the ones asked for when they exist, else the chosen version
 * (default: the latest) against the one before it. The first version has nothing before it, so it is compared
 * with the one after. Left is always a real version different from right. Null with fewer than two versions.
 */
export function pickPair(versions: number[], from?: number, to?: number): [number, number] | null {
	const sorted = [...new Set(versions)].sort((a, b) => a - b);
	if (sorted.length < 2) return null;
	const has = (v: number | undefined): v is number => v !== undefined && sorted.includes(v);
	const right = has(to) ? to : sorted[sorted.length - 1]!;
	if (has(from) && from !== right) return [from, right];
	const before = sorted.filter((v) => v < right).pop();
	if (before !== undefined) return [before, right];
	return [right, sorted.find((v) => v > right)!];
}
