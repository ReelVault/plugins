import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { waitForHealth } from "./client";
import { E2E_ROOT } from "./state";

const CONTROL_PATH = join(E2E_ROOT, "supervisor.json");
const PID_PATH = join(E2E_ROOT, "supervisor.pid");

interface ControlFile {
	cmd: "restart" | "stop" | null;
	generation: number;
	serverPid?: number;
	error?: string;
}

export function isSupervisorRunning(): boolean {
	if (!existsSync(PID_PATH)) return false;
	const pid = Number.parseInt(readFileSync(PID_PATH, "utf8").trim(), 10);
	if (Number.isNaN(pid)) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function readControl(): ControlFile {
	if (!existsSync(CONTROL_PATH)) return { cmd: null, generation: 0 };
	return JSON.parse(readFileSync(CONTROL_PATH, "utf8")) as ControlFile;
}

export async function restartServer(): Promise<void> {
	const before = readControl();
	const beforeGeneration = before.generation;
	const beforePid = before.serverPid;
	writeFileSync(CONTROL_PATH, `${JSON.stringify({ cmd: "restart", generation: beforeGeneration }, null, "\t")}\n`);
	const deadline = Date.now() + 90_000;
	while (Date.now() < deadline) {
		await Bun.sleep(500);
		const control = readControl();
		if (typeof control.error === "string" && control.error.length > 0) {
			throw new Error(`restartServer: supervisor failed to restart the server: ${control.error}`);
		}
		if (control.generation > beforeGeneration && (await waitForHealth())) {
			if (beforePid !== undefined && control.serverPid !== undefined && control.serverPid === beforePid) {
				throw new Error("restartServer: server PID did not change (restart was a no-op)");
			}
			return;
		}
	}
	throw new Error("restartServer: supervisor did not complete restart in time");
}

export async function stopServer(): Promise<void> {
	const current = readControl();
	writeFileSync(CONTROL_PATH, `${JSON.stringify({ ...current, cmd: "stop", generation: current.generation }, null, "\t")}\n`);
	const deadline = Date.now() + 20_000;
	while (Date.now() < deadline) {
		await Bun.sleep(500);
		if (!(await waitForHealth())) return;
	}
	throw new Error("stopServer: server still healthy after 20s");
}
