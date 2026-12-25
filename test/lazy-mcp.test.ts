/// <reference types="vite/types/importMeta.d.ts" />
import { describe, expect, it } from "vitest";

const sources = import.meta.glob<string>("../src/server/**/*.ts", { query: "?raw", import: "default", eager: true });

/** Matches `import … from`, `export … from` and bare imports of mcp.ts or the MCP library, but not `import type` or `import()`. */
const STATIC_MCP = /^\s*(?:import|export)(?!\s+type\b)\s*(?:[\w$*{}\s,]+from\s*)?["'](?:[^"']*\/mcp\.ts|@modelcontextprotocol\/[^"']+)["']/m;

describe("the MCP code stays out of the main bundle", () => {
	// One static import anywhere would put the library back into every cold start, with nothing else failing.
	it("only the /mcp route loads mcp.ts, with import()", () => {
		const offenders = Object.keys(sources).filter((path) => !path.endsWith("/mcp.ts") && STATIC_MCP.test(sources[path]!));
		expect(offenders).toEqual([]);
		expect(sources["../src/server/index.ts"]).toContain(`import("./mcp.ts")`);
	});

	it("the check recognises the imports that would undo it", () => {
		for (const code of [
			`import { handleMcp } from "./mcp.ts";`,
			`import {\n\ttype A,\n\thandleMcp,\n} from "./mcp.ts";`,
			`import * as mcp from "../server/mcp.ts";`,
			`import "./mcp.ts";`,
			`export { handleMcp } from "./mcp.ts";`,
			`export * from "./mcp.ts";`,
			`import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";`,
		]) {
			expect(code).toMatch(STATIC_MCP);
		}
		for (const code of [`import type { A } from "./mcp.ts";`, `const { handleMcp } = await import("./mcp.ts");`, `export const load = () => import("./mcp.ts");`]) {
			expect(code).not.toMatch(STATIC_MCP);
		}
	});
});
