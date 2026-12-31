// Keeps the dashboard's stylesheet on the design system's scales (DESIGN.md). Plain Node, like the CLI tests.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8").replaceAll("\r\n", "\n");
const css = read("src/client/styles.css").replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " "));
const lines = css.split("\n");

/** Declarations of the properties matching `prop`, with the line each is on. */
const declarations = (prop) =>
	lines.flatMap((line, i) => {
		const m = line.match(/^\s+([\w-]+): ([^;]+);/);
		return m && prop.test(m[1]) ? [{ at: `styles.css:${i + 1}`, name: m[1], value: m[2] }] : [];
	});

/** Custom properties set on :root: [light, dark]. Dark only overrides what differs. */
function palettes(source) {
	const vars = (block) => Object.fromEntries([...block.matchAll(/--([\w-]+):\s*(#[0-9a-f]{3,6})/g)].map((m) => [m[1], m[2]]));
	const [light, dark] = [...source.matchAll(/:root\s*\{([^}]*)\}/g)].map((m) => vars(m[1])).filter((v) => v.bg);
	return { light, dark: { ...light, ...dark } };
}

test("spacing uses the --space tokens", () => {
	// Optical nudges: centring the swipe divider and its line, the diff sign, and the track inside a segmented control.
	const nudges = new Set(["margin-left: -22px", "margin-left: -1px", "margin-left: -4px", "padding: 3px"]);
	const off = declarations(/^(padding|margin|gap|row-gap|column-gap)/).filter(
		({ name, value }) => /\dpx/.test(value.replace(/calc\([^;]*var\(--space-[^;]*\)/g, "")) && !nudges.has(`${name}: ${value}`),
	);
	assert.deepEqual(off, []);
});

test("corners use the --radius tokens", () => {
	assert.deepEqual(
		declarations(/^border-radius$/).filter(({ value }) => !/^(0|50%|inherit|(calc\()?var\(--radius)/.test(value)),
		[],
	);
});

test("type uses the --text sizes and three weights", () => {
	assert.deepEqual(
		declarations(/^font(-size|-weight)?$/).filter(({ name, value }) =>
			name === "font-weight" ? !/^(400|600|700)$/.test(value) : !/^(inherit|((400|600|700) )?var\(--text(-\w+)?\)(\/[\d.]+ var\(--\w+\)| var\(--\w+\))?)$/.test(value),
		),
		[],
	);
	// The pages visitors see can't use the tokens, so check the values. Sizes in em belong to rendered Markdown.
	const sizes = [...css.matchAll(/--text[\w-]*:\s*(\d+)px/g)].map((m) => m[1]);
	const pages = read("src/server/render.ts");
	const used = [...pages.matchAll(/font(?:-size)?:(?:\d+ )?([\d.]+)px/g)].map((m) => m[1]);
	const weights = [...pages.matchAll(/font(?:-weight)?:(\d{3})\b/g)].map((m) => m[1]);
	assert.ok(sizes.length === 6 && used.length > 0 && weights.length > 0);
	assert.deepEqual(used.filter((px) => !sizes.includes(px)), []);
	assert.deepEqual(weights.filter((w) => !["400", "600", "700"].includes(w)), []);
});

test("text, fields and focus rings have enough contrast in both themes", () => {
	const luminance = (hex) => {
		const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
		return 0.2126 * r + 0.7152 * g + 0.0722 * b;
	};
	const ratio = (a, b) => {
		const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
		return (hi + 0.05) / (lo + 0.05);
	};
	const pairs = [
		...["bg", "surface", "surface-2"].flatMap((b) => ["fg", "fg-2", "muted"].map((f) => [f, b, 4.5])),
		...["fg", "muted", "accent"].map((f) => [f, "accent-soft", 4.5]),
		...["ok", "warn", "danger"].map((f) => [f, `${f}-soft`, 4.5]),
		["danger", "surface", 4.5],
		...["line-field", "focus"].flatMap((f) => [[f, "bg", 3], [f, "surface", 3]]),
	];
	for (const [theme, colours] of Object.entries(palettes(css))) {
		for (const [f, b, min] of pairs) {
			const r = ratio(colours[f], colours[b]);
			assert.ok(r >= min, `${theme}: --${f} on --${b} is ${r.toFixed(2)}:1, needs ${min}:1`);
		}
	}
});

test("the pages visitors see use the dashboard's colours", () => {
	const app = palettes(css);
	const pages = palettes(read("src/server/render.ts"));
	// render.ts has its own short names for two of them.
	const same = { card: "surface", code: "surface-2" };
	const hex = (c) => (c.length === 4 ? `#${[...c.slice(1)].map((d) => d + d).join("")}` : c);
	for (const theme of ["light", "dark"]) {
		for (const [name, value] of Object.entries(pages[theme])) {
			if (name === "err") continue;
			assert.equal(hex(value), hex(app[theme][same[name] ?? name]), `${theme} --${name}`);
		}
	}
});
