// The CLI's own tests. They run in plain Node (`npm test` starts them), not in workerd like the rest.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { win32 } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../bin/artifacts.mjs", import.meta.url));
const TOKEN = `art_${"x".repeat(24)}`;

// Makes the CLI take its Windows path on any system, and prints what it would hand to powershell.exe.
const FAKE_WINDOWS = `data:text/javascript,${encodeURIComponent(`
import child_process from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
child_process.spawnSync = (file, args, { cwd, input, env }) => {
	console.error("CALL " + JSON.stringify({ file, cwd, args, input, target: env?.ARTIFACTS_CRED_TARGET }));
	return { status: 0, stdout: "${TOKEN}", stderr: "" };
};
syncBuiltinESMExports();
Object.defineProperty(process, "platform", { value: "win32" });
`)}`;

let server;
let port;
before(async () => {
	server = createServer((_, res) => {
		res.setHeader("content-type", "application/json");
		res.end(JSON.stringify({ user: { name: "Test" }, token: { name: "test", prefix: "art_xxxx" } }));
	});
	await new Promise((done) => server.listen(0, done));
	port = server.address().port;
});
after(() => server.close());

/** Runs a command and returns the credential helper calls it made. */
async function helperCalls(command, address, input = "") {
	const env = { ...process.env };
	delete env.ARTIFACTS_TOKEN;
	delete env.ARTIFACTS_URL;
	const child = spawn(process.execPath, ["--import", FAKE_WINDOWS, CLI, command, "--server", address], { env });
	let output = "";
	child.stderr.on("data", (chunk) => (output += chunk));
	child.stdin.end(input);
	await new Promise((done) => child.on("close", done));
	return output.split("\n").filter((line) => line.startsWith("CALL ")).map((line) => JSON.parse(line.slice(5)));
}

for (const [command, input] of [["whoami"], ["login", TOKEN], ["logout"]]) {
	test(`${command} runs the same credential script for every server`, async () => {
		const [one] = await helperCalls(command, `http://localhost:${port}`, input);
		const [other] = await helperCalls(command, `http://127.0.0.1:${port}`, input);
		assert.equal(one.target, `artifacts:localhost:${port}`);
		assert.equal(other.target, `artifacts:127.0.0.1:${port}`);
		assert.deepEqual(one.args, other.args);
		assert.equal(one.input, input ?? "");
	});

	test(`${command} uses the PowerShell in the Windows folder`, async () => {
		const [{ file, cwd }] = await helperCalls(command, `http://localhost:${port}`, input);
		const folder = win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0");
		assert.equal(file, win32.join(folder, "powershell.exe"));
		assert.equal(cwd, folder);
	});
}

test("a server name with punctuation reaches the credential helper unchanged", async () => {
	const [plain] = await helperCalls("logout", "https://example.invalid");
	const [punctuated] = await helperCalls("logout", "https://it's.example.invalid");
	assert.equal(punctuated.target, "artifacts:it's.example.invalid");
	assert.deepEqual(punctuated.args, plain.args);
});
