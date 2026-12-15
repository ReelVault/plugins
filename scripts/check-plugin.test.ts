import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { PLUGIN_CAPABILITIES } from "@reelvault/sdk/plugin";
import { createPluginTestHost } from "@reelvault/sdk/testing";
import { formatReport, runCheckPlugin } from "./check-plugin";
import type { Diagnostic } from "./lib/check-plugin/common";
import { HOST_CAPABILITIES, MAX_SOURCE_FILE_BYTES, MAX_SOURCE_FILES, MAX_SOURCE_LINE_LENGTH, sourceFiles } from "./lib/check-plugin/source";

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "check-plugin-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function write(file: string, content: string): void {
	const path = join(dir, file);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

function manifest(overrides: Record<string, unknown> = {}): string {
	return JSON.stringify(
		{
			id: "org.reelvault.demo",
			name: "Demo",
			version: "1.0.0",
			entry: "./index.ts",
			capabilities: ["httpFetch", "storage"],
			...overrides,
		},
		null,
		"\t",
	);
}

function setup(): void {
	write("plugin.json", manifest());
	write("package.json", JSON.stringify({ version: "1.0.0" }));
	write("index.ts", 'await host.storage.set("key", 1);\n');
}

function repeated<T>(count: number, make: (index: number) => T): T[] {
	return Array.from({ length: count }, (_, index) => make(index));
}

const PROVIDER_KINDS = ["metadata", "subtitle", "analyzer", "search", "discovery", "auth", "notification"] as const;

function fullContributions(operationCount: number): Record<string, unknown> {
	return {
		operations: repeated(operationCount, (index) => ({ id: `op${index}`, phase: "before" })),
		events: repeated(64, (index) => `event${index}`),
		providers: PROVIDER_KINDS.flatMap((kind, kindIndex) =>
			repeated(128, (index) => ({ id: `provider${kindIndex}provider${index}`, kind })),
		),
		routes: repeated(64, (index) => ({ method: "GET", path: `/route${index}`, access: "user" })),
		jobs: repeated(64, (index) => `job${index}`),
		services: repeated(32, (index) => ({ id: `org.reelvault.demo.svc${index}`, version: "1.0.0" })),
	};
}

function summary(report: { readonly diagnostics: readonly Diagnostic[] }): Array<[string, string]> {
	return report.diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.message]);
}

/**
 * Method names one host namespace exposes: own function properties for the
 * plain-object namespaces, prototype methods for a class-instance namespace
 * (`services`), whose own fields are private state, not API.
 */
function hostMethodNames(value: object): string[] {
	const prototype: unknown = Object.getPrototypeOf(value);
	const owner: object = typeof prototype === "object" && prototype !== null && prototype !== Object.prototype ? prototype : value;
	const names: string[] = [];
	for (const key of Reflect.ownKeys(owner)) {
		if (typeof key !== "string" || key === "constructor") continue;
		if (typeof Reflect.get(owner, key) === "function") names.push(key);
	}

	return names.toSorted();
}

function isNamespaceCandidate(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Map) && !(value instanceof Set);
}

/**
 * The SDK host surface as the test host actually builds it, with every
 * capability declared so the capability-gated slots are present. Test-driver
 * state on the host (captures, seeded data) carries no methods and drops out;
 * the capability-free `logger` namespace is filtered by the caller.
 */
function sdkHostSurface(): Map<string, string[]> {
	const host: object = createPluginTestHost({ declaredCapabilities: [...PLUGIN_CAPABILITIES] });
	const surface = new Map<string, string[]>();
	for (const key of Reflect.ownKeys(host)) {
		if (typeof key !== "string") continue;
		const value: unknown = Reflect.get(host, key);
		if (!isNamespaceCandidate(value)) continue;
		const methods = hostMethodNames(value);
		if (methods.length === 0) continue;
		surface.set(key, methods);
		// One nested namespace exists: `host.realtime.rooms.<method>`.
		for (const [nestedKey, nestedValue] of Object.entries(value)) {
			if (!isNamespaceCandidate(nestedValue)) continue;
			const nestedMethods = hostMethodNames(nestedValue);
			if (nestedMethods.length > 0) surface.set(`${key}.${nestedKey}`, nestedMethods);
		}
	}

	return surface;
}

const TESTS_MISSING = ["TESTS_MISSING", "no *.test.ts found next to the plugin or in its test folder"] as const;
const TESTS_MISSING_ERROR: Diagnostic = {
	file: "plugin.json",
	line: 1,
	severity: "error",
	code: "TESTS_MISSING",
	message: "no *.test.ts found next to the plugin or in its test folder",
};

describe("check-plugin", () => {
	test("accepts a v1 plugin whose host calls match declared capabilities", async () => {
		setup();

		const report = await runCheckPlugin({ dir });

		expect(summary(report)).toEqual([[...TESTS_MISSING]]);
		expect(report.errors).toBe(0);
		expect(report.warnings).toBe(1);
		expect(report.ok).toBe(true);
	});

	test("accepts a v2 plugin whose permissions cover declared capabilities", async () => {
		write(
			"plugin.json",
			manifest({
				apiVersion: 2,
				permissions: [
					{ name: "httpFetch", reason: "fetch artwork" },
					{ name: "storage", reason: "persist settings" },
				],
			}),
		);
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		write("index.ts", 'await host.storage.set("key", 1);\n');

		const report = await runCheckPlugin({ dir });

		expect(summary(report)).toEqual([[...TESTS_MISSING]]);
		expect(report.errors).toBe(0);
	});

	test("rejects a v2 plugin with an undeclared permission", async () => {
		write("plugin.json", manifest({ apiVersion: 2, permissions: [{ name: "httpFetch", reason: "fetch artwork" }] }));
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		write("index.ts", 'await host.storage.set("key", 1);\n');

		const report = await runCheckPlugin({ dir });

		expect(summary(report)).toEqual([
			[...TESTS_MISSING],
			["MANIFEST_PERMISSION_MISSING", "apiVersion 2 is missing a permission for 'storage'"],
		]);
		expect(report.errors).toBe(1);
		expect(report.ok).toBe(false);
	});

	test("validates service contract ids separately from operation ids", async () => {
		const id = "org.reelvault.test.kitchen-sink.probe";
		write(
			"plugin.json",
			manifest({
				provides: [{ id, version: "1.0.0" }],
				requires: [{ id, version: "^1.0.0" }],
				contributes: { services: [{ id, version: "1.0.0" }] },
			}),
		);
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		write("index.ts", 'await host.storage.set("key", 1);\n');

		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);

		write(
			"plugin.json",
			manifest({
				provides: [{ id: "foo-", version: "1.0.0" }],
				requires: [{ id: ".foo", version: "1.0.0" }],
				contributes: { services: [{ id: "Foo", version: "1.0.0" }] },
			}),
		);

		const invalid = await runCheckPlugin({ dir });
		expect(invalid.errors).toBe(3);
		const diagnostics = summary(invalid);
		expect(diagnostics).toContainEqual([
			"MANIFEST_CONTRIBUTION_INVALID",
			"manifest contributes.services[0].id is not a valid service id (contributes.services[0])",
		]);
		expect(diagnostics).toContainEqual([
			"MANIFEST_CONTRIBUTION_INVALID",
			"manifest provides[0].id is not a valid service id (provides[0])",
		]);
		expect(diagnostics).toContainEqual([
			"MANIFEST_CONTRIBUTION_INVALID",
			"manifest requires[0].id is not a valid service id (requires[0])",
		]);
	});

	test("rejects a bare fetch call and suggests the host API", async () => {
		setup();
		write("index.ts", 'const response = await fetch("https://example.com");\n');

		const report = await runCheckPlugin({ dir });

		expect(summary(report)).toEqual([
			["FORBIDDEN_API", "bare fetch( is not allowed; use host.http.fetch (declare httpFetch)"],
			[...TESTS_MISSING],
		]);
		const forbidden = report.diagnostics.find((diagnostic) => diagnostic.code === "FORBIDDEN_API");
		expect(forbidden).toEqual({
			file: "index.ts",
			line: 1,
			severity: "error",
			code: "FORBIDDEN_API",
			message: "bare fetch( is not allowed; use host.http.fetch (declare httpFetch)",
		});
	});

	test("rejects host.http.fetch when httpFetch is not declared", async () => {
		write("plugin.json", manifest({ capabilities: ["storage"] }));
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		write("index.ts", 'await host.http.fetch("https://example.com");\n');

		const report = await runCheckPlugin({ dir });

		expect(summary(report)).toEqual([
			["HOST_CAPABILITY_UNDECLARED", "host.http.fetch requires capability 'httpFetch' which is not declared in plugin.json"],
			[...TESTS_MISSING],
		]);
	});

	test("maps operation hooks to the searchHooks capability", async () => {
		write("plugin.json", manifest({ capabilities: ["storage"] }));
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		write("index.ts", 'host.operations.before("search.query", () => undefined);\n');

		const rejected = await runCheckPlugin({ dir });
		expect(summary(rejected)).toEqual([
			["HOST_CAPABILITY_UNDECLARED", "host.operations.before requires capability 'searchHooks' which is not declared in plugin.json"],
			[...TESTS_MISSING],
		]);

		write("plugin.json", manifest({ capabilities: ["searchHooks"] }));
		const accepted = await runCheckPlugin({ dir });
		expect(summary(accepted)).toEqual([[...TESTS_MISSING]]);
	});

	test("requires httpPublicRoute, not httpRoute, for a public route", async () => {
		write("plugin.json", manifest({ capabilities: ["httpRoute"] }));
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		write("index.ts", 'await host.routes.register({ method: "POST", path: "/hook", access: "public", handler: async () => ({}) });\n');

		const rejected = await runCheckPlugin({ dir });
		expect(summary(rejected)).toEqual([
			["HOST_CAPABILITY_UNDECLARED", "host.routes.register requires capability 'httpPublicRoute' which is not declared in plugin.json"],
			[...TESTS_MISSING],
		]);

		// The host grants exactly one route capability per registration, so the public grant alone suffices.
		write("plugin.json", manifest({ capabilities: ["httpPublicRoute"] }));
		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);

		// The `route({...})` wrapper form is a public registration too.
		write("plugin.json", manifest({ capabilities: ["httpRoute"] }));
		write(
			"index.ts",
			'await host.routes.register(route({ method: "POST", path: "/hook", access: "public", handler: async () => ({}) }));\n',
		);
		const wrapped = await runCheckPlugin({ dir });
		expect(summary(wrapped)).toContainEqual([
			"HOST_CAPABILITY_UNDECLARED",
			"host.routes.register requires capability 'httpPublicRoute' which is not declared in plugin.json",
		]);
	});

	test("requires httpRoute for a non-public route and ignores access nested in the handler", async () => {
		write("plugin.json", manifest({ capabilities: ["httpPublicRoute"] }));
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		write(
			"index.ts",
			'await host.routes.register({ method: "GET", path: "/status", access: "user", handler: async () => ({ access: "public" }) });\n',
		);

		const rejected = await runCheckPlugin({ dir });
		expect(summary(rejected)).toEqual([
			["HOST_CAPABILITY_UNDECLARED", "host.routes.register requires capability 'httpRoute' which is not declared in plugin.json"],
			[...TESTS_MISSING],
		]);

		write("plugin.json", manifest({ capabilities: ["httpRoute"] }));
		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);
	});

	test("maps every hook to eventHandler, including the auth and admin hooks", async () => {
		const hooks = [
			"beforeArtifactCreate",
			"beforeMediaRecognition",
			"beforeMetadataSave",
			"beforeUserRegister",
			"beforeUserLogin",
			"beforeUserCreate",
			"beforeProfileCreate",
			"beforeStreamInit",
			"beforeSeek",
			"beforeDownloadQueue",
			"beforeNotificationCreate",
			"beforeLibraryCreate",
			"beforeSettingsUpdate",
		] as const;
		write("plugin.json", manifest({ capabilities: ["storage"] }));
		write("package.json", JSON.stringify({ version: "1.0.0" }));

		for (const hook of hooks) {
			write("index.ts", `host.hooks.${hook}(() => undefined);\n`);

			const rejected = await runCheckPlugin({ dir });
			expect(summary(rejected)).toEqual([
				["HOST_CAPABILITY_UNDECLARED", `host.hooks.${hook} requires capability 'eventHandler' which is not declared in plugin.json`],
				[...TESTS_MISSING],
			]);
		}

		write("plugin.json", manifest({ capabilities: ["eventHandler"] }));
		write("index.ts", "host.hooks.beforeUserLogin(() => undefined);\nhost.hooks.beforeSettingsUpdate(() => undefined);\n");
		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);
	});

	test("requires metadataRead for host.metadata.list", async () => {
		write("plugin.json", manifest({ capabilities: ["storage"] }));
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		write("index.ts", "await host.metadata.list({ limit: 1 });\n");

		const rejected = await runCheckPlugin({ dir });
		expect(summary(rejected)).toEqual([
			["HOST_CAPABILITY_UNDECLARED", "host.metadata.list requires capability 'metadataRead' which is not declared in plugin.json"],
			[...TESTS_MISSING],
		]);

		write("plugin.json", manifest({ capabilities: ["metadataRead"] }));
		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);
	});

	test("requires profilePolicy for host.profilePolicies", async () => {
		write("plugin.json", manifest({ capabilities: ["storage"] }));
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		write(
			"index.ts",
			'host.profilePolicies.defineRule({ key: "quota", type: "boolean", default: true });\nawait host.profilePolicies.getForProfile("profile-1");\n',
		);

		const rejected = await runCheckPlugin({ dir });
		expect(summary(rejected)).toEqual([
			[
				"HOST_CAPABILITY_UNDECLARED",
				"host.profilePolicies.defineRule requires capability 'profilePolicy' which is not declared in plugin.json",
			],
			[
				"HOST_CAPABILITY_UNDECLARED",
				"host.profilePolicies.getForProfile requires capability 'profilePolicy' which is not declared in plugin.json",
			],
			[...TESTS_MISSING],
		]);

		write("plugin.json", manifest({ capabilities: ["profilePolicy"] }));
		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);
	});

	test("requires historyRead for the optional host.history slot", async () => {
		write("plugin.json", manifest({ capabilities: ["storage"] }));
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		write("index.ts", "await host.history?.read({});\nawait host.history?.stats({});\n");

		const rejected = await runCheckPlugin({ dir });
		expect(summary(rejected)).toEqual([
			["HOST_CAPABILITY_UNDECLARED", "host.history.read requires capability 'historyRead' which is not declared in plugin.json"],
			["HOST_CAPABILITY_UNDECLARED", "host.history.stats requires capability 'historyRead' which is not declared in plugin.json"],
			[...TESTS_MISSING],
		]);

		write("plugin.json", manifest({ capabilities: ["historyRead"] }));
		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);
	});

	test("requires pluginService for host.services, including generic calls", async () => {
		write("plugin.json", manifest({ capabilities: ["storage"] }));
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		write(
			"index.ts",
			'host.services.provide({ id: "org.example.probe", version: "1.0.0" }, { ping: () => "pong" });\n' +
				'host.services.get<Probe>("org.example.probe");\n' +
				'const resolved = host.services.require("org.example.probe");\n' +
				"host.services.list();\n",
		);

		const rejected = await runCheckPlugin({ dir });
		expect(summary(rejected)).toEqual([
			["HOST_CAPABILITY_UNDECLARED", "host.services.provide requires capability 'pluginService' which is not declared in plugin.json"],
			["HOST_CAPABILITY_UNDECLARED", "host.services.get requires capability 'pluginService' which is not declared in plugin.json"],
			["HOST_CAPABILITY_UNDECLARED", "host.services.require requires capability 'pluginService' which is not declared in plugin.json"],
			["HOST_CAPABILITY_UNDECLARED", "host.services.list requires capability 'pluginService' which is not declared in plugin.json"],
			[...TESTS_MISSING],
		]);

		write("plugin.json", manifest({ capabilities: ["pluginService"] }));
		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);
	});

	test("requires realtimeRooms for realtime rooms and eventHandler for broadcasts", async () => {
		write("plugin.json", manifest({ capabilities: ["eventHandler"] }));
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		write(
			"index.ts",
			'host.realtime.rooms.open("room-1");\nhost.realtime.rooms.get("room-1");\nhost.realtime.rooms.list();\nhost.realtime.broadcast("ready", {});\n',
		);

		const rejected = await runCheckPlugin({ dir });
		expect(summary(rejected)).toEqual([
			["HOST_CAPABILITY_UNDECLARED", "host.realtime.rooms.open requires capability 'realtimeRooms' which is not declared in plugin.json"],
			["HOST_CAPABILITY_UNDECLARED", "host.realtime.rooms.get requires capability 'realtimeRooms' which is not declared in plugin.json"],
			["HOST_CAPABILITY_UNDECLARED", "host.realtime.rooms.list requires capability 'realtimeRooms' which is not declared in plugin.json"],
			[...TESTS_MISSING],
		]);

		write("plugin.json", manifest({ capabilities: ["realtimeRooms", "eventHandler"] }));
		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);
	});

	test("HOST_CAPABILITIES covers the SDK host surface exactly, with known capability names", () => {
		const surface = sdkHostSurface();
		// Anchors so a broken enumeration cannot pass vacuously; `logger` is the
		// capability-free namespace the checker exempts (source.ts CAPABILITY_FREE_NAMESPACES).
		expect(surface.has("logger")).toBe(true);
		expect(surface.has("operations")).toBe(true);
		expect(surface.has("realtime.rooms")).toBe(true);
		expect(surface.size).toBeGreaterThan(20);

		const expected = new Set<string>();
		for (const [namespace, methods] of surface) {
			if (namespace === "logger") continue;
			for (const method of methods) expected.add(`${namespace}.${method}`);
		}
		const mapped = new Set(
			Object.entries(HOST_CAPABILITIES).flatMap(([namespace, methods]) => Object.keys(methods).map((method) => `${namespace}.${method}`)),
		);
		expect([...expected].filter((name) => !mapped.has(name)).toSorted()).toEqual([]);
		expect([...mapped].filter((name) => !expected.has(name)).toSorted()).toEqual([]);

		// Every mapped value is a real SDK capability, except the `operation`/`route`
		// sentinels the checker resolves per call site.
		const capabilities = new Set<string>(PLUGIN_CAPABILITIES);
		const unknown = new Set<string>();
		for (const methods of Object.values(HOST_CAPABILITIES)) {
			for (const capability of Object.values(methods)) {
				if (capability !== "operation" && capability !== "route" && !capabilities.has(capability)) unknown.add(capability);
			}
		}
		expect([...unknown].toSorted()).toEqual([]);
	});

	test("rejects a capability outside the SDK vocabulary", async () => {
		write("plugin.json", manifest({ capabilities: ["telepathy"] }));
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		write("index.ts", "export const answer = 42;\n");

		const report = await runCheckPlugin({ dir });

		expect(summary(report)).toEqual([
			[...TESTS_MISSING],
			["MANIFEST_CAPABILITY_UNKNOWN", "manifest capability 'telepathy' is not in PLUGIN_CAPABILITY_SET"],
		]);
	});

	test("rejects a UI surface that declares both a tag and a schema", async () => {
		setup();
		write(
			"ui.json",
			JSON.stringify(
				{
					name: "Demo",
					version: "1.0.0",
					entry: "./dist/ui/index.js",
					pages: [{ id: "main", path: "main", name: "Main", tag: "demo-panel", schema: { body: [] } }],
				},
				null,
				"\t",
			),
		);

		const report = await runCheckPlugin({ dir });

		expect(summary(report)).toEqual([
			[...TESTS_MISSING],
			["UI_SURFACE_SOURCE_INVALID", "ui.json pages[0] must declare exactly one of tag, schema or schemaRef"],
		]);
	});

	test("resolves schema dialog references to a declared dialog", async () => {
		setup();
		write(
			"ui.json",
			JSON.stringify(
				{
					name: "Demo",
					version: "1.0.0",
					dialogs: [{ id: "report", title: "Report", schema: { body: [] } }],
					pages: [
						{
							id: "main",
							path: "main",
							name: "Main",
							schema: { body: [{ type: "button", label: "Open", action: { type: "openDialog", dialog: "report" } }] },
						},
					],
				},
				null,
				"\t",
			),
		);

		const report = await runCheckPlugin({ dir });

		expect(summary(report)).toEqual([[...TESTS_MISSING]]);
	});

	test("rejects a package.json version that differs from the manifest", async () => {
		setup();
		write("package.json", JSON.stringify({ version: "1.0.1" }));

		const report = await runCheckPlugin({ dir });

		expect(summary(report)).toEqual([
			["VERSION_MISMATCH", "package.json version '1.0.1' does not match plugin.json version '1.0.0'"],
			[...TESTS_MISSING],
		]);
	});

	test("rejects a changelog heading for a different version", async () => {
		setup();
		write("changelog.md", "# v0.9.0\n\n- Changed something.\n");

		const report = await runCheckPlugin({ dir });

		expect(summary(report)).toEqual([
			["CHANGELOG_VERSION_MISMATCH", "changelog.md first line must be '# v1.0.0' (found '# v0.9.0')"],
			[...TESTS_MISSING],
		]);
	});

	test("allows a documented forbidden API only on the same line", async () => {
		setup();
		write("index.ts", 'const response = fetch("https://example.com"); // check-plugin: allow fixture probe\n');

		const allowed = await runCheckPlugin({ dir });
		expect(summary(allowed)).toEqual([[...TESTS_MISSING]]);

		write("index.ts", '// check-plugin: allow fixture probe\nconst response = fetch("https://example.com");\n');
		const rejected = await runCheckPlugin({ dir });
		expect(summary(rejected)).toEqual([
			["FORBIDDEN_API", "bare fetch( is not allowed; use host.http.fetch (declare httpFetch)"],
			[...TESTS_MISSING],
		]);
		const forbidden = rejected.diagnostics.find((diagnostic) => diagnostic.code === "FORBIDDEN_API");
		expect(forbidden?.line).toBe(2);
	});

	test("warns about unknown host methods without failing the check", async () => {
		setup();
		write("index.ts", 'host.telemetry.track("page-view");\n');

		const report = await runCheckPlugin({ dir });

		expect(summary(report)).toEqual([
			["HOST_METHOD_UNKNOWN", "unknown host method 'host.telemetry.track'; update the checker if this is a supported API"],
			[...TESTS_MISSING],
		]);
		expect(report.diagnostics.find((diagnostic) => diagnostic.code === "HOST_METHOD_UNKNOWN")?.severity).toBe("warning");
		expect(report.ok).toBe(true);
	});

	test("fails on missing tests only in strict mode", async () => {
		setup();

		const report = await runCheckPlugin({ dir, strictTests: true });

		expect(report.diagnostics).toEqual([TESTS_MISSING_ERROR]);
		expect(report.errors).toBe(1);
		expect(report.ok).toBe(false);
	});

	test("reports a missing plugin directory as an actionable error", async () => {
		const missing = join(dir, "absent");

		const report = await runCheckPlugin({ dir: missing });

		expect(report.diagnostics).toEqual([
			{
				file: missing,
				line: 1,
				severity: "error",
				code: "PLUGIN_DIR_MISSING",
				message: `plugin directory '${missing}' does not exist`,
			},
		]);
		expect(report.errors).toBe(1);
	});

	test("skips build output, dependencies and non-TypeScript sources", async () => {
		write("plugin.json", manifest());
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		const fetchCall = 'const response = fetch("https://example.com");\n';
		write("ui/dist/index.js", "x".repeat(MAX_SOURCE_LINE_LENGTH + 1));
		write("build/bundle.ts", fetchCall);
		write("node_modules/pkg/index.ts", fetchCall);
		write("vendor/lib.ts", fetchCall);
		write("coverage/report.ts", fetchCall);
		write("src/generated.min.ts", fetchCall);
		write("src/ok.ts", "export const ok = 1;\n");

		const files = await sourceFiles(dir, dir);
		expect(files.map((path) => relative(dir, path).split(sep).join("/"))).toEqual(["src/ok.ts"]);

		const report = await runCheckPlugin({ dir });
		expect(summary(report)).toEqual([[...TESTS_MISSING]]);
	});

	test("warns for a source file above the byte cap without reading it", async () => {
		setup();
		const content = `const response = fetch("https://example.com");\n${"x".repeat(MAX_SOURCE_FILE_BYTES)}`;
		const size = Buffer.byteLength(content);
		write("src/large.ts", content);

		const report = await runCheckPlugin({ dir });

		expect(summary(report)).toEqual([
			[...TESTS_MISSING],
			["SOURCE_FILE_TOO_LARGE", `source file is ${size} bytes; skip analysis above ${MAX_SOURCE_FILE_BYTES} bytes`],
		]);
		expect(report.errors).toBe(0);
		expect(report.diagnostics.some((diagnostic) => diagnostic.code === "FORBIDDEN_API")).toBe(false);
	});

	test("warns for a minified-looking source line without scanning it", async () => {
		setup();
		write("src/minified.ts", `const response = fetch("https://example.com");${"x".repeat(MAX_SOURCE_LINE_LENGTH)}`);

		const report = await runCheckPlugin({ dir });

		expect(summary(report)).toEqual([
			[...TESTS_MISSING],
			["SOURCE_FILE_MINIFIED", `source file has a line longer than ${MAX_SOURCE_LINE_LENGTH} characters and was skipped`],
		]);
		expect(report.errors).toBe(0);
	});

	test("caps the number of analyzed source files", async () => {
		write("plugin.json", manifest());
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		for (let index = 0; index < MAX_SOURCE_FILES + 1; index += 1)
			write(`src/f${String(index).padStart(3, "0")}.ts`, "export const n = 0;\n");

		const report = await runCheckPlugin({ dir });

		expect(summary(report)).toEqual([
			["SOURCE_FILE_LIMIT", `source analysis is limited to ${MAX_SOURCE_FILES} files; skipped 1 file`],
			[...TESTS_MISSING],
		]);
		expect(report.errors).toBe(0);
	});

	test("scans a normal UI TypeScript file without tripping the token cap", async () => {
		write("plugin.json", manifest({ capabilities: ["httpFetch"] }));
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		const lines: string[] = [];
		for (let index = 0; index < 499; index += 1) lines.push(`export const value${index} = ${index};`);
		lines.push("export const css = `color: #fff; background: #123456;`;");
		lines.push('const state = host.storage.get("key");');
		write("ui/index.ts", `${lines.join("\n")}\n`);

		const report = await runCheckPlugin({ dir });

		expect(summary(report)).toEqual([
			[...TESTS_MISSING],
			["HOST_CAPABILITY_UNDECLARED", "host.storage.get requires capability 'storage' which is not declared in plugin.json"],
		]);
		expect(report.diagnostics.find((diagnostic) => diagnostic.code === "HOST_CAPABILITY_UNDECLARED")).toEqual({
			file: "ui/index.ts",
			line: 501,
			severity: "error",
			code: "HOST_CAPABILITY_UNDECLARED",
			message: "host.storage.get requires capability 'storage' which is not declared in plugin.json",
		});
		expect(report.diagnostics.some((diagnostic) => diagnostic.code === "SOURCE_TOKENS_LIMIT")).toBe(false);
	});

	test("ignores template tooling sources but still checks runtime fetch", async () => {
		write("plugin.json", manifest());
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		write("index.test.ts", 'test("plugin works", () => undefined);\n');
		write("scripts/build.ts", 'import { mkdirSync } from "node:fs";\nconst child = Bun.spawn(["echo", "build"]);\n');
		write("scripts/check.ts", 'import { readFileSync } from "node:fs";\n');
		write("scripts/check.test.ts", 'import { writeFileSync } from "node:fs";\n');
		write("scripts/postinstall.ts", 'const child = Bun.spawn(["echo", "install"]);\n');
		write("tests/e2e.ts", 'import { readFileSync } from "node:fs";\n');
		write("src/detect.ts", "export const detected = true;\n");
		write("src/detect.test.ts", 'import { readFileSync } from "node:fs";\n');
		write("ui/schema.ts", "export const schema = 1;\n");

		const clean = await runCheckPlugin({ dir });

		expect(summary(clean)).toEqual([]);
		expect(clean.errors).toBe(0);
		expect(clean.warnings).toBe(0);

		write("index.ts", 'const response = fetch("https://example.com");\n');
		const rejected = await runCheckPlugin({ dir });

		expect(summary(rejected)).toEqual([["FORBIDDEN_API", "bare fetch( is not allowed; use host.http.fetch (declare httpFetch)"]]);
	});

	test("accepts contribution lists at their caps and rejects each list one past its cap", async () => {
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		write("index.ts", 'await host.storage.set("key", 1);\n');

		const lists: Array<[string, number, (index: number) => unknown]> = [
			["operations", 64, (index) => ({ id: `op${index}`, phase: "before" })],
			["events", 64, (index) => `event${index}`],
			["routes", 64, (index) => ({ method: "GET", path: `/route${index}`, access: "user" })],
			["jobs", 64, (index) => `job${index}`],
			["services", 32, (index) => ({ id: `org.reelvault.demo.svc${index}`, version: "1.0.0" })],
		];
		for (const [name, cap, make] of lists) {
			write("plugin.json", manifest({ contributes: { [name]: repeated(cap, make) } }));
			expect(summary(await runCheckPlugin({ dir })), `${name} at cap`).toEqual([[...TESTS_MISSING]]);

			write("plugin.json", manifest({ contributes: { [name]: repeated(cap + 1, make) } }));
			const over = await runCheckPlugin({ dir });
			expect(summary(over), `${name} over cap`).toContainEqual([
				"MANIFEST_CONTRIBUTION_INVALID",
				`manifest contributes.${name} has too many entries (max ${cap}) (contributes.${name})`,
			]);
			expect(over.errors).toBe(1);
		}
	});

	test("caps providers per kind and in total, accepting mixed kinds under the total", async () => {
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		write("index.ts", 'await host.storage.set("key", 1);\n');

		write(
			"plugin.json",
			manifest({ contributes: { providers: repeated(128, (index) => ({ id: `provider${index}`, kind: "metadata" })) } }),
		);
		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);

		write(
			"plugin.json",
			manifest({ contributes: { providers: repeated(129, (index) => ({ id: `provider${index}`, kind: "metadata" })) } }),
		);
		const perKind = await runCheckPlugin({ dir });
		expect(summary(perKind)).toContainEqual([
			"MANIFEST_CONTRIBUTION_INVALID",
			"manifest contributes.providers has too many 'metadata' providers (max 128) (contributes.providers)",
		]);
		expect(perKind.errors).toBe(1);

		write("plugin.json", manifest({ contributes: fullContributions(0) }));
		// `fullContributions` with zero operations carries 896 mixed-kind providers: at the providers cap, under the 1184 total.
		const mixed = await runCheckPlugin({ dir });
		expect(summary(mixed)).toEqual([[...TESTS_MISSING]]);

		const overTotal = manifest({
			contributes: {
				providers: [
					...PROVIDER_KINDS.flatMap((kind, kindIndex) => repeated(128, (index) => ({ id: `provider${kindIndex}provider${index}`, kind }))),
					{ id: "providerextra", kind: "metadata" },
				],
			},
		});
		write("plugin.json", overTotal);
		const over = await runCheckPlugin({ dir });
		expect(summary(over)).toContainEqual([
			"MANIFEST_CONTRIBUTION_INVALID",
			"manifest contributes.providers has too many entries (max 896) (contributes.providers)",
		]);
		expect(summary(over)).toContainEqual([
			"MANIFEST_CONTRIBUTION_INVALID",
			"manifest contributes.providers has too many 'metadata' providers (max 128) (contributes.providers)",
		]);
		expect(over.errors).toBe(2);
	});

	test("caps the total number of contributions, accepting the sum of every per-list cap", async () => {
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		write("index.ts", 'await host.storage.set("key", 1);\n');

		write("plugin.json", manifest({ contributes: fullContributions(64) }));
		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);

		write("plugin.json", manifest({ contributes: fullContributions(65) }));
		const over = await runCheckPlugin({ dir });
		expect(summary(over)).toContainEqual([
			"MANIFEST_CONTRIBUTION_INVALID",
			"manifest contributes has too many entries (max 1184) (contributes)",
		]);
		expect(summary(over)).toContainEqual([
			"MANIFEST_CONTRIBUTION_INVALID",
			"manifest contributes.operations has too many entries (max 64) (contributes.operations)",
		]);
		expect(over.errors).toBe(2);
	});

	test("emits machine-readable diagnostics with severity in JSON mode", async () => {
		setup();

		const report = await runCheckPlugin({ dir });
		const parsed: unknown = JSON.parse(formatReport(report, true));

		expect(parsed).toEqual({
			ok: true,
			errors: 0,
			warnings: 1,
			diagnostics: [{ ...TESTS_MISSING_ERROR, severity: "warning" }],
		});
	});
});
