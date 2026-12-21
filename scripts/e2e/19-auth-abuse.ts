import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, rmSync } from "node:fs";
import { join } from "node:path";

import { Api, waitForHealth } from "./lib/client";
import { Suite } from "./lib/report";
import { E2E_ROOT, REPORTS_DIR, SERVER_DIR } from "./lib/state";

const suite = new Suite("19-auth-abuse");

// The shared server runs with SETUP_TOKEN_ENABLED=false so 00-bootstrap can
// create the first administrator from loopback. This suite starts a separate
// fresh server with the token enabled and the default rate limits untouched.
const PORT = 4661;
const ORIGIN = `http://localhost:${PORT}`;
const ROOT_DIR = join(E2E_ROOT, "auth-abuse");
const LOG_PATH = join(E2E_ROOT, "auth-abuse-server.log");
const SETUP_TOKEN = "e2e-setup-token-0123456789abcdef0123456789abcdef";

const ADMIN = {
	name: "Auth Abuse Admin",
	email: "admin-auth-abuse@reelvault.local",
	password: "E2eAdmin#4661x",
};

function serverEnv(): NodeJS.ProcessEnv {
	return {
		...process.env,
		APP_PORT: String(PORT),
		ROOT_DIR,
		NODE_ENV: "production",
		APP_WEB_DIST: join(ROOT_DIR, "web"),
		SETUP_TOKEN_ENABLED: "true",
		SETUP_TOKEN,
	};
}

async function waitForServer(child: ChildProcess): Promise<void> {
	const deadline = Date.now() + 60_000;
	while (Date.now() < deadline) {
		if (child.exitCode !== null || child.signalCode !== null) throw new Error(`auth-abuse server exited early, see ${LOG_PATH}`);
		if (await waitForHealth(ORIGIN)) return;
		await Bun.sleep(250);
	}
	throw new Error(`auth-abuse server did not become healthy, see ${LOG_PATH}`);
}

async function stopServer(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return;
	child.kill("SIGTERM");
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline) {
		if (child.exitCode !== null || child.signalCode !== null) return;
		await Bun.sleep(100);
	}
	child.kill("SIGKILL");
}

async function main(): Promise<void> {
	if (await waitForHealth(ORIGIN)) throw new Error(`port ${PORT} already serves a server; stop it before running 19-auth-abuse`);
	rmSync(ROOT_DIR, { recursive: true, force: true });
	mkdirSync(ROOT_DIR, { recursive: true });
	mkdirSync(REPORTS_DIR, { recursive: true });
	const logFd = openSync(LOG_PATH, "a");
	const child = spawn("bun", ["run", "src/index.ts"], {
		cwd: SERVER_DIR,
		env: serverEnv(),
		stdio: ["ignore", logFd, logFd],
	});
	closeSync(logFd);

	try {
		await waitForServer(child);
		const api = new Api(undefined, ORIGIN);

		await suite.case("setup state reports a required token", async (s) => {
			const response = await api.get<{ required?: boolean; tokenRequired?: boolean }>("/v1/setup");
			s.expect(response.status === 200, `GET /v1/setup -> ${response.status} ${JSON.stringify(response.body)}`);
			s.expect(response.body.required === true, "setup is not required on a fresh server");
			s.expect(response.body.tokenRequired === true, "setup token is not required with SETUP_TOKEN_ENABLED=true");
		});

		await suite.case("setup rejects missing and wrong tokens", async (s) => {
			const missing = await api.post<object>("/v1/setup", {
				body: ADMIN,
				headers: { origin: ORIGIN },
			});
			s.expect(missing.status === 403, `missing setup token -> ${missing.status} ${JSON.stringify(missing.body)}`);

			const wrong = await api.post<object>("/v1/setup", {
				body: ADMIN,
				headers: { origin: ORIGIN, "x-setup-token": "wrong-setup-token-0123456789abcdef" },
			});
			s.expect(wrong.status === 403, `wrong setup token -> ${wrong.status} ${JSON.stringify(wrong.body)}`);

			const status = await api.get<{ required?: boolean }>("/v1/setup");
			s.expect(status.body.required === true, "a rejected setup request created an administrator");
		});

		await suite.case("setup accepts the configured token", async (s) => {
			const created = await api.post<object>("/v1/setup", {
				body: ADMIN,
				headers: { origin: ORIGIN, "x-setup-token": SETUP_TOKEN },
			});
			s.expect(created.status === 200 || created.status === 201, `valid setup token -> ${created.status} ${JSON.stringify(created.body)}`);

			const status = await api.get<{ required?: boolean }>("/v1/setup");
			s.expect(status.body.required === false, "setup is still required after creating the administrator");
		});

		await suite.case("login is rate-limited after five failed attempts", async (s) => {
			const statuses: number[] = [];
			let retryAfterSeconds: number | undefined;
			let retryAfterHeader: string | null = null;
			for (let attempt = 0; attempt < 6; attempt += 1) {
				const response = await api.post<{ params?: { retryAfterSeconds?: number } }>("/v1/auth/login", {
					body: { email: ADMIN.email, password: "definitely-wrong-password" },
					headers: { origin: ORIGIN },
				});
				statuses.push(response.status);
				if (response.status === 429) {
					retryAfterSeconds = response.body.params?.retryAfterSeconds;
					retryAfterHeader = response.headers.get("retry-after");
					break;
				}
			}
			s.expect(
				statuses.slice(0, 5).every((status) => status !== 429),
				`429 arrived before the sixth attempt: ${statuses.join(",")}`,
			);
			s.expect(statuses[5] === 429, `expected 429 on the sixth attempt, got ${statuses.join(",")}`);
			s.expect(typeof retryAfterSeconds === "number" && retryAfterSeconds > 0, `missing retryAfterSeconds (${String(retryAfterSeconds)})`);
			s.expect(retryAfterHeader !== null && Number(retryAfterHeader) > 0, `missing Retry-After header (${String(retryAfterHeader)})`);
		});
	} finally {
		await stopServer(child);
	}

	await suite.finish();
}

main().catch((error) => {
	console.error(error);
	process.exit(1);
});
