import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, openSync, readFileSync, writeFileSync } from "node:fs";

import { waitForHealth } from "./lib/client";
import { BASE_URL, DATA_DIR, E2E_ROOT, SERVER_DIR, SERVER_LOG, WEB_DIST } from "./lib/state";

interface ControlFile {
	cmd: "restart" | "stop" | null;
	generation: number;
	serverPid?: number;
	error?: string;
}

const CONTROL_PATH = `${E2E_ROOT}/supervisor.json`;
const PID_PATH = `${E2E_ROOT}/supervisor.pid`;

function readControl(): ControlFile {
	if (!existsSync(CONTROL_PATH)) return { cmd: null, generation: 0 };
	return JSON.parse(readFileSync(CONTROL_PATH, "utf8")) as ControlFile;
}

function writeControl(control: ControlFile): void {
	writeFileSync(CONTROL_PATH, `${JSON.stringify(control, null, "\t")}\n`);
}

function serverEnv(): NodeJS.ProcessEnv {
	return {
		...process.env,
		APP_PORT: String(4660),
		ROOT_DIR: DATA_DIR,
		APP_WEB_DIST: WEB_DIST,
		NODE_ENV: "production",
		// Shared suites install plugins and run first-run setup without a token;
		// server rate limits stay at their defaults (19-auth-abuse tests them).
		SETUP_TOKEN_ENABLED: "false",
	};
}

let _child: ChildProcess | null = null;

function spawnServer(): void {
	const logFile = openSync(SERVER_LOG, "a");
	const child = spawn("bun", ["run", "src/index.ts"], {
		cwd: SERVER_DIR,
		env: serverEnv(),
		stdio: ["ignore", logFile, logFile],
	});
	_child = child;
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (child.exitCode !== null || child.signalCode !== null) return true;
		await Bun.sleep(100);
	}
	return child.exitCode !== null || child.signalCode !== null;
}

async function startServer(forceSpawn = false): Promise<void> {
	if (!forceSpawn && (await waitForHealth(BASE_URL))) return;
	spawnServer();
	const deadline = Date.now() + 60_000;
	while (Date.now() < deadline) {
		await Bun.sleep(500);
		if (await waitForHealth(BASE_URL)) return;
		if (_child && (_child.exitCode !== null || _child.signalCode !== null)) break;
	}
	throw new Error(`server did not become healthy, see ${SERVER_LOG}`);
}

async function stopServer(): Promise<void> {
	const child = _child;
	if (child?.exitCode === null && child.signalCode === null) {
		child.kill("SIGTERM");
		let exited = await waitForExit(child, 10_000);
		if (!exited) {
			child.kill("SIGKILL");
			exited = await waitForExit(child, 3_000);
		}
		if (!exited) throw new Error("server process did not exit after SIGTERM/SIGKILL");
	}
	if (_child === child) _child = null;

	// Fallback for a server this supervisor did not spawn itself: ask whoever
	// listens on the E2E port to stop, then require health to disappear.
	if (await waitForHealth(BASE_URL)) {
		const proc = Bun.spawnSync(["ss", "-tlnp", "-H"]);
		for (const line of proc.stdout.toString().split("\n")) {
			if (!line.includes(":4660")) continue;
			for (const match of line.matchAll(/pid=(\d+)/g)) {
				try {
					process.kill(Number.parseInt(match[1], 10), "SIGTERM");
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
				}
			}
		}
	}

	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline) {
		if (!(await waitForHealth(BASE_URL))) return;
		await Bun.sleep(250);
	}
	throw new Error("server did not stop within 10s");
}

async function main(): Promise<void> {
	writeFileSync(PID_PATH, `${process.pid}\n`);
	writeControl({ cmd: null, generation: 0 });
	await startServer();
	writeControl({ cmd: null, generation: 0, serverPid: _child?.pid });
	console.log("supervisor ready");
	while (true) {
		await Bun.sleep(400);
		const control = readControl();
		if (control.cmd === "restart") {
			console.log("restart requested");
			try {
				await stopServer();
				await startServer(true);
				writeControl({ cmd: null, generation: control.generation + 1, serverPid: _child?.pid });
				console.log(`restart done (generation ${control.generation + 1})`);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				console.error("restart failed:", error);
				writeControl({ cmd: null, generation: control.generation, error: message });
			}
		} else if (control.cmd === "stop") {
			console.log("stop requested");
			try {
				await stopServer();
				writeControl({ cmd: null, generation: control.generation });
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				console.error("stop failed:", error);
				writeControl({ cmd: null, generation: control.generation, error: message });
			}
		}
	}
}

process.on("SIGTERM", () => {
	stopServer()
		.finally(() => process.exit(0))
		.catch(() => process.exit(1));
});

main().catch((error) => {
	console.error(error);
	process.exit(1);
});
