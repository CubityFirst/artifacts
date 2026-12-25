import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

type Fetch = (request: Request, env: Env, ctx: ExecutionContext) => Promise<Response>;

/** Imports the Worker anew: like a new isolate, it hasn't checked the schema yet. */
async function newIsolate() {
	vi.resetModules();
	const { ensureSchema } = await import("../src/server/db.ts");
	const { default: worker } = await import("../src/server/index.ts");
	return { ensureSchema, worker, fetch: worker.fetch as unknown as Fetch };
}

/** `env` that logs each database round trip (a batch is one) and runs `before` ahead of it. */
function watched(before: (trip: number) => unknown = () => {}) {
	const raw = new WeakMap<object, D1PreparedStatement>();
	const trips: string[] = [];
	const trip = async <T>(sql: string, run: () => Promise<T>) => {
		await before(trips.push(sql));
		return run();
	};
	const wrap = (statement: D1PreparedStatement, sql: string): D1PreparedStatement => {
		const proxy = new Proxy(statement, {
			get(target, prop) {
				const value = Reflect.get(target, prop);
				if (typeof value !== "function") return value;
				return (...args: unknown[]) =>
					prop === "bind" ? wrap(value.apply(target, args), sql) : trip(sql, () => value.apply(target, args));
			},
		});
		raw.set(proxy, statement);
		return proxy;
	};
	const db = new Proxy(env.DB, {
		get(target, prop) {
			if (prop === "prepare") return (sql: string) => wrap(target.prepare(sql), sql);
			if (prop === "batch") {
				return (statements: D1PreparedStatement[]) => trip("batch", () => target.batch(statements.map((s) => raw.get(s) ?? s)));
			}
			const value = Reflect.get(target, prop);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const over: Record<string, unknown> = { DB: db, ASSETS: { fetch: async () => new Response("static file") } };
	const bindings: Env = new Proxy(env, { get: (target, key) => (key in over ? over[key as string] : Reflect.get(target, key)) });
	return { bindings, trips };
}

/** Holds every database trip until `open` is called. */
function gated() {
	let open!: () => void;
	const gate = new Promise<void>((resolve) => (open = resolve));
	return { ...watched(() => gate), open };
}

const versions = async () =>
	(await env.DB.prepare(`SELECT version FROM schema_version ORDER BY rowid`).all<{ version: number }>()).results.map((r) => r.version);

const schema = async () =>
	(await env.DB.prepare(`SELECT name, sql FROM sqlite_master WHERE name NOT LIKE '\\_cf%' ESCAPE '\\' ORDER BY name`).all()).results;

async function emptyDatabase() {
	// Newest first, so a table goes before the ones it refers to.
	const tables = await env.DB.prepare(
		`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\' AND name NOT LIKE 'sqlite%' ORDER BY rowid DESC`,
	).all<{ name: string }>();
	for (const { name } of tables.results) await env.DB.prepare(`DROP TABLE ${name}`).run();
}

/** Long enough for a request that isn't held back to finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

const app = (path: string, init?: RequestInit) => new Request(`${env.APP_ORIGIN}${path}`, init);

describe("applying the schema", () => {
	beforeEach(emptyDatabase);

	it("migrates a fresh database fully, then takes one trip in the next isolate", async () => {
		const fresh = watched();
		await (await newIsolate()).ensureSchema(fresh.bindings.DB);
		const applied = await versions();
		expect(applied.length).toBeGreaterThan(0);
		expect(applied).toEqual(applied.map((_, i) => i + 1));
		// The check, then one transaction per migration.
		expect(fresh.trips).toHaveLength(1 + applied.length);
		await env.DB.prepare(`SELECT COUNT(*) FROM tag_guard`).run();

		const upToDate = watched();
		const isolate = await newIsolate();
		await isolate.ensureSchema(upToDate.bindings.DB);
		await isolate.ensureSchema(upToDate.bindings.DB);
		expect(upToDate.trips).toHaveLength(1);
		expect(await versions()).toEqual(applied);
	});

	it("applies only the missing migration to a database one version behind", async () => {
		await (await newIsolate()).ensureSchema(env.DB);
		const [applied, complete] = [await versions(), await schema()];

		await emptyDatabase();
		const interrupted = watched((trip) => {
			if (trip === 1 + applied.length) throw new Error("D1 is down");
		});
		const isolate = await newIsolate();
		await expect(isolate.ensureSchema(interrupted.bindings.DB)).rejects.toThrow("D1 is down");
		expect(await versions()).toEqual(applied.slice(0, -1));

		// The same isolate tries again.
		const behind = watched();
		await isolate.ensureSchema(behind.bindings.DB);
		expect(behind.trips).toHaveLength(2);
		expect(await versions()).toEqual(applied);
		expect(await schema()).toEqual(complete);
	});
});

describe("the first request of an isolate", () => {
	beforeAll(async () => (await newIsolate()).ensureSchema(env.DB));

	for (const [name, request] of [
		["/healthz", () => app("/healthz")],
		["HEAD /healthz", () => app("/healthz", { method: "HEAD" })],
		["the API", () => app("/api/me")],
		["an unknown API path", () => app("/api/nope")],
		["sign-in", () => app("/auth/callback")],
		["MCP", () => app("/mcp", { method: "POST", headers: { authorization: "Bearer art_x" }, body: "{}" })],
		["uploads", () => app("/v1/artifacts", { method: "POST", headers: { authorization: "Bearer art_x" }, body: "{}" })],
		["an artifact page", () => new Request(`${env.CONTENT_ORIGIN}/some-slug/`)],
		["a file on the content origin", () => new Request(`${env.CONTENT_ORIGIN}/assets/index.js`)],
	] as const) {
		it(`waits for the schema check: ${name}`, async () => {
			const { fetch } = await newIsolate();
			const { bindings, trips, open } = gated();
			const ctx = createExecutionContext();
			let done = false;
			const response = fetch(request(), bindings, ctx).finally(() => (done = true));
			await settle();
			expect(done).toBe(false);
			expect(trips).toEqual(["batch"]);
			open();
			await response;
			await waitOnExecutionContext(ctx);
		});
	}

	it("waits for the schema check: the scheduled handler", async () => {
		const { worker } = await newIsolate();
		const { bindings, trips, open } = gated();
		const ctx = createExecutionContext();
		const run = worker.scheduled(createScheduledController(), bindings, ctx);
		await settle();
		expect(trips).toEqual(["batch"]);
		open();
		await run;
		await waitOnExecutionContext(ctx);
	});

	for (const path of ["/", "/a/some-id", "/assets/index.js"]) {
		it(`serves ${path} during the check, and the API call after it shares that check`, async () => {
			const { fetch } = await newIsolate();
			const { bindings, trips, open } = gated();
			const ctx = createExecutionContext();
			const page = await fetch(app(path), bindings, ctx);
			expect(await page.text()).toBe("static file");
			expect(page.headers.get("x-frame-options")).toBe("DENY");

			let done = false;
			const health = fetch(app("/healthz"), bindings, ctx).finally(() => (done = true));
			await settle();
			expect(done).toBe(false);
			open();
			expect((await health).status).toBe(200);
			await waitOnExecutionContext(ctx);
			expect(trips).toEqual(["batch"]);
		});
	}

	it("tries a failed check again on the next request", async () => {
		const { fetch } = await newIsolate();
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const { bindings, trips } = watched((trip) => {
			if (trip <= 2) throw new Error("D1 is down");
		});
		const ctx = createExecutionContext();
		expect((await fetch(app("/"), bindings, ctx)).status).toBe(200);
		await waitOnExecutionContext(ctx);
		expect(log).toHaveBeenCalledWith("Schema check failed:", expect.objectContaining({ message: "D1 is down" }));
		log.mockRestore();

		await expect(fetch(app("/healthz"), bindings, ctx)).rejects.toThrow("D1 is down");
		expect((await fetch(app("/healthz"), bindings, ctx)).status).toBe(200);
		expect(trips).toHaveLength(3);
	});
});
