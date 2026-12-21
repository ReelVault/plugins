import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";

import { PLUGIN_CAPABILITIES, PLUGIN_CSP_MAX_SOURCES, validateManifestDocument } from "@reelvault/sdk/plugin";
import { createPluginTestHost } from "@reelvault/sdk/testing";

import { formatReport, runCheckPlugin } from "./check-plugin";
import type { Diagnostic } from "./lib/check-plugin/common";
import { isSafeHref } from "./lib/check-plugin/common";
import {
	checkSource,
	HOST_CAPABILITIES,
	MAX_SOURCE_FILE_BYTES,
	MAX_SOURCE_FILES,
	MAX_SOURCE_LINE_LENGTH,
	sourceFiles,
} from "./lib/check-plugin/source";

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

/** The SDK the checker compares against, read at test time so a bump keeps these tests honest. */
async function installedSdkVersion(): Promise<string> {
	const loaded: unknown = (await import("@reelvault/sdk/package.json")).default;
	if (typeof loaded === "object" && loaded !== null && "version" in loaded && typeof loaded.version === "string") return loaded.version;

	throw new Error("installed SDK version unavailable");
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

const TESTS_MISSING = [
	"TESTS_MISSING",
	"no *.test.ts, *.test.tsx, *.spec.ts or *.spec.tsx found next to the plugin or in its test folder",
] as const;
const TESTS_MISSING_ERROR: Diagnostic = {
	file: "plugin.json",
	line: 1,
	severity: "error",
	code: "TESTS_MISSING",
	message: "no *.test.ts, *.test.tsx, *.spec.ts or *.spec.tsx found next to the plugin or in its test folder",
};

describe("isSafeHref", () => {
	test("accepts site-relative paths and absolute http(s) URLs", () => {
		expect(isSafeHref("/admin/plugins")).toBe(true);
		expect(isSafeHref("/v1/ext/org.reelvault.demo/page?a=1")).toBe(true);
		expect(isSafeHref("https://example.com/plugin")).toBe(true);
		expect(isSafeHref("http://localhost:3030/")).toBe(true);
	});

	test("rejects protocol-relative, backslash-smuggled and non-http(s) values", () => {
		expect(isSafeHref("//evil.example")).toBe(false);
		expect(isSafeHref("/\\evil.example")).toBe(false);
		expect(isSafeHref("/path\\segment")).toBe(false);
		expect(isSafeHref("\\evil.example")).toBe(false);
		expect(isSafeHref("/\t/evil.example")).toBe(false);
		expect(isSafeHref("/\n/evil.example")).toBe(false);
		expect(isSafeHref("/\r/evil.example")).toBe(false);
		expect(isSafeHref("/\u0000/evil.example")).toBe(false);
		expect(isSafeHref("/\u007f/evil.example")).toBe(false);
		expect(isSafeHref("https://example.com/\tevil")).toBe(false);
		expect(isSafeHref(" https://example.com")).toBe(false);
		expect(isSafeHref("/admin/plugins ")).toBe(false);
		const scriptScheme = ["java", "script"].join("");
		expect(isSafeHref(`${scriptScheme}:alert(1)`)).toBe(false);
		expect(isSafeHref("data:text/html,hi")).toBe(false);
		expect(isSafeHref("")).toBe(false);
	});
});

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

	test("accepts every SDK plugin HTTP method on contributed routes", async () => {
		setup();
		write(
			"plugin.json",
			manifest({
				contributes: {
					routes: ["DELETE", "GET", "PATCH", "POST", "PUT"].map((method, index) => ({
						method,
						path: `/route${index}`,
						access: "user",
					})),
				},
			}),
		);

		const report = await runCheckPlugin({ dir });

		expect(summary(report)).toEqual([[...TESTS_MISSING]]);
		expect(report.errors).toBe(0);
	});

	test("rejects unsupported and lowercase contributed route methods", async () => {
		setup();
		write(
			"plugin.json",
			manifest({
				contributes: {
					routes: [
						{ method: "FETCH", path: "/fetch", access: "user" },
						{ method: "get", path: "/lowercase", access: "user" },
					],
				},
			}),
		);

		const report = await runCheckPlugin({ dir });

		expect(summary(report)).toEqual([
			[...TESTS_MISSING],
			[
				"MANIFEST_CONTRIBUTION_INVALID",
				"manifest contributes.routes[0].method must be one of DELETE, GET, PATCH, POST, PUT (contributes.routes[0].method)",
			],
			[
				"MANIFEST_CONTRIBUTION_INVALID",
				"manifest contributes.routes[1].method must be one of DELETE, GET, PATCH, POST, PUT (contributes.routes[1].method)",
			],
		]);
		expect(report.errors).toBe(2);
		expect(report.ok).toBe(false);
	});

	test("rejects contributed route paths outside the production grammar", async () => {
		setup();
		const invalid: Array<[string, string]> = [
			["/items/", "Plugin HTTP route path must not end with '/'"],
			["/items//42", "Plugin HTTP route has an invalid path segment: "],
			["/items/:1bad", "Plugin HTTP route has an invalid parameter: :1bad"],
			["/items/:", "Plugin HTTP route has an invalid parameter: :"],
			["/items/:id/:id", "Plugin HTTP route has an invalid parameter: :id"],
			["/items/café", "Plugin HTTP route has an invalid path segment: café"],
			["/items/%20", "Plugin HTTP route has an invalid path segment: %20"],
		];
		write(
			"plugin.json",
			manifest({
				contributes: {
					routes: invalid.map(([path]) => ({ method: "GET", path, access: "user" })),
				},
			}),
		);

		const report = await runCheckPlugin({ dir });

		expect(summary(report)).toEqual([
			[...TESTS_MISSING],
			...invalid.map(([, refusal], index): [string, string] => [
				"MANIFEST_CONTRIBUTION_INVALID",
				`manifest contributes.routes[${index}].path is invalid: ${refusal} (contributes.routes[${index}].path)`,
			]),
		]);
		expect(report.errors).toBe(invalid.length);
		expect(report.ok).toBe(false);
	});

	test("accepts root, literal and parameter contributed route paths", async () => {
		setup();
		write(
			"plugin.json",
			manifest({
				contributes: {
					routes: [
						{ method: "GET", path: "/", access: "user" },
						{ method: "GET", path: "/items/:itemId/settings/:section_2", access: "user" },
						{ method: "POST", path: "/items/:itemId/settings/:section_2", access: "admin" },
						{ method: "GET", path: "/items/new", access: "public" },
						{ method: "GET", path: "/items/old", access: "user" },
						{ method: "DELETE", path: "/a-b_c.d/:A9", access: "user" },
					],
				},
			}),
		);

		const report = await runCheckPlugin({ dir });

		expect(summary(report)).toEqual([[...TESTS_MISSING]]);
		expect(report.errors).toBe(0);
	});

	test("rejects an exact duplicate contributed route once, under the duplicate rule", async () => {
		setup();
		write(
			"plugin.json",
			manifest({
				contributes: {
					routes: [
						{ method: "GET", path: "/items", access: "user" },
						{ method: "GET", path: "/items", access: "admin" },
						{ method: "POST", path: "/items", access: "user" },
					],
				},
			}),
		);

		const report = await runCheckPlugin({ dir });

		expect(summary(report)).toEqual([
			[...TESTS_MISSING],
			["MANIFEST_CONTRIBUTION_INVALID", "manifest contributes.routes[1] is registered more than once (contributes.routes[1])"],
		]);
		expect(report.errors).toBe(1);
	});

	test("rejects contributed routes whose shapes conflict on the same method", async () => {
		setup();
		write(
			"plugin.json",
			manifest({
				contributes: {
					routes: [
						{ method: "GET", path: "/items/:id", access: "user" },
						{ method: "GET", path: "/items/new", access: "user" },
						{ method: "POST", path: "/items/new", access: "user" },
						{ method: "GET", path: "/things/:name", access: "user" },
						{ method: "GET", path: "/things/:other", access: "user" },
					],
				},
			}),
		);

		const report = await runCheckPlugin({ dir });

		expect(summary(report)).toEqual([
			[...TESTS_MISSING],
			[
				"MANIFEST_CONTRIBUTION_INVALID",
				"manifest contributes.routes[1] conflicts with an existing route: GET /items/new (contributes.routes[1])",
			],
			[
				"MANIFEST_CONTRIBUTION_INVALID",
				"manifest contributes.routes[4] conflicts with an existing route: GET /things/:other (contributes.routes[4])",
			],
		]);
		expect(report.errors).toBe(2);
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

	test("rejects raw HTML sinks in plugin UI sources", () => {
		const collect = (source: string, file = "ui/index.ts"): Diagnostic[] => {
			const diagnostics: Diagnostic[] = [];
			checkSource(source, file, new Set<string>(), (diagFile, line, severity, code, message) => {
				diagnostics.push({ file: diagFile, line, severity, code, message });
			});
			return diagnostics;
		};

		const sinks: Array<[string, string]> = [
			["element.innerHTML = value;\n", "innerHTML assignment is not allowed in plugin UI; build DOM nodes and set textContent"],
			["element.innerHTML += value;\n", "innerHTML assignment is not allowed in plugin UI; build DOM nodes and set textContent"],
			['element["innerHTML"] = value;\n', "innerHTML assignment is not allowed in plugin UI; build DOM nodes and set textContent"],
			["element.outerHTML = value;\n", "outerHTML assignment is not allowed in plugin UI; build DOM nodes and set textContent"],
			[
				'element.insertAdjacentHTML("beforeend", value);\n',
				"insertAdjacentHTML( is not allowed in plugin UI; build DOM nodes and set textContent",
			],
			[
				"const view = <div dangerouslySetInnerHTML={{ __html: value }} />;\n",
				"dangerouslySetInnerHTML is not allowed in plugin UI; build DOM nodes and set textContent",
			],
			["const frame = <iframe srcDoc={value} />;\n", "srcDoc assignment is not allowed in plugin UI; build DOM nodes and set textContent"],
			["document.write(value);\n", "document.write( is not allowed in plugin UI; build DOM nodes and set textContent"],
		];
		for (const [source, message] of sinks) {
			const diagnostics = collect(source, source.includes("<") ? "ui/widget.tsx" : "ui/index.ts");
			expect(diagnostics).toEqual([
				{ file: source.includes("<") ? "ui/widget.tsx" : "ui/index.ts", line: 1, severity: "error", code: "FORBIDDEN_HTML_SINK", message },
			]);
		}

		// Reads, comparisons, strings and comments are not sinks.
		for (const source of [
			"const html = element.innerHTML;\n",
			"const same = element.innerHTML === value;\n",
			'const sample = "<div>innerHTML = x</div>";\n',
			"// element.innerHTML = value\n",
		]) {
			expect(collect(source), source).toEqual([]);
		}
		// Backend plugin sources do not render into the host page.
		expect(collect("element.innerHTML = buildPage();\n", "index.ts")).toEqual([]);
	});

	test("scans code inside template interpolations, including nested templates and brace depth", async () => {
		setup();
		const forbidden = ["FORBIDDEN_API", "bare fetch( is not allowed; use host.http.fetch (declare httpFetch)"] as const;
		for (const source of [
			`const s = \`\${fetch("https://example.com")}\`;\n`,
			`const s = \`x \${\`y \${fetch("https://example.com")}\`} z\`;\n`,
			`const s = \`\${{ key: fetch("https://example.com") }}\`;\n`,
			`const s = \`\${"}"}\`; const r = fetch("https://example.com");\n`,
		]) {
			write("index.ts", source);

			const report = await runCheckPlugin({ dir });
			expect(summary(report), source).toEqual([[forbidden[0], forbidden[1]], [...TESTS_MISSING]]);
		}

		// Host calls inside an interpolation are capability-checked like any other code.
		write("plugin.json", manifest({ capabilities: ["storage"] }));
		write("index.ts", `const s = \`\${host.http.fetch("https://example.com")}\`;\n`);
		expect(summary(await runCheckPlugin({ dir }))).toEqual([
			["HOST_CAPABILITY_UNDECLARED", "host.http.fetch requires capability 'httpFetch' which is not declared in plugin.json"],
			[...TESTS_MISSING],
		]);

		// Plain template text is not code: the words fetch( in it are not a call.
		setup();
		write("index.ts", "const s = `call fetch( now`;\n");
		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);

		// An escaped interpolation opener is template text, not code.
		write("index.ts", `const s = \`\\\${fetch("https://example.com")}\`;\n`);
		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);
	});

	test("reads a public route access declared after a template interpolation in the path", async () => {
		setup();
		const source = `await host.routes.register({ path: \`/x/\${id}\`, access: "public", handler: async () => ({}) });\n`;

		write("plugin.json", manifest({ capabilities: ["httpPublicRoute"] }));
		write("index.ts", source);
		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);

		// The access is still read as public: the ordinary route grant alone does not cover it.
		write("plugin.json", manifest({ capabilities: ["httpRoute"] }));
		expect(summary(await runCheckPlugin({ dir }))).toEqual([
			["HOST_CAPABILITY_UNDECLARED", "host.routes.register requires capability 'httpPublicRoute' which is not declared in plugin.json"],
			[...TESTS_MISSING],
		]);
	});

	test("does not let a regex literal hide the rest of the line, and still lexes division", async () => {
		setup();
		const forbidden = ["FORBIDDEN_API", "bare fetch( is not allowed; use host.http.fetch (declare httpFetch)"] as const;
		for (const source of [
			'const re = /https?:\\/\\//; const r = fetch("https://example.com");\n',
			'const re = /[/]/; const r = fetch("https://example.com");\n',
			'const re = /a\\/\\*/; const r = fetch("https://example.com");\n',
			'const q = a / b / c; const r = fetch("https://example.com");\n',
			'const half = 10 / 2; const r = fetch("https://example.com");\n',
		]) {
			write("index.ts", source);

			const report = await runCheckPlugin({ dir });
			expect(summary(report), source).toEqual([[forbidden[0], forbidden[1]], [...TESTS_MISSING]]);
		}

		// An escaped paren inside a regex is pattern text, not a call.
		write("index.ts", "const re = /fetch\\(/;\n");
		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);

		// Division by a numeric literal or a postfix expression does not turn the following comment into code.
		write("index.ts", "const half = 10 / 2; // never call fetch(url) or process.env\nconst step = i++ / 2; // never call fetch(url)\n");
		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);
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

	test("checks bracketed host access like dot access", async () => {
		write("plugin.json", manifest({ capabilities: ["storage"] }));
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		for (const source of [
			'await host["http"].fetch("https://example.com");\n',
			'await host.http["fetch"]("https://example.com");\n',
			'await host["http"]["fetch"]("https://example.com");\n',
			"await host['http'].fetch(\"https://example.com\");\n",
		]) {
			write("index.ts", source);

			const rejected = await runCheckPlugin({ dir });
			expect(summary(rejected), source).toEqual([
				["HOST_CAPABILITY_UNDECLARED", "host.http.fetch requires capability 'httpFetch' which is not declared in plugin.json"],
				[...TESTS_MISSING],
			]);
		}

		write("plugin.json", manifest({ capabilities: ["httpFetch"] }));
		write("index.ts", 'await host["http"].fetch("https://example.com");\n');
		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);
	});

	test("checks host calls through a variable alias of a namespace or method", async () => {
		write("plugin.json", manifest({ capabilities: ["storage"] }));
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		for (const source of [
			'const h = host.http;\nawait h.fetch("https://example.com");\n',
			'const f = host.http.fetch;\nawait f("https://example.com");\n',
			// Destructuring binds the same host method; the call is not the global fetch.
			'const { fetch } = host.http;\nawait fetch("https://example.com");\n',
			'const { fetch: f } = host.http;\nawait f("https://example.com");\n',
			'const { fetch }: PluginHttp = host.http;\nawait fetch("https://example.com");\n',
		]) {
			write("index.ts", source);

			const rejected = await runCheckPlugin({ dir });
			expect(summary(rejected), source).toEqual([
				["HOST_CAPABILITY_UNDECLARED", "host.http.fetch requires capability 'httpFetch' which is not declared in plugin.json"],
				[...TESTS_MISSING],
			]);
		}

		// A type annotation is not a destructuring pattern: F is a type, not host.http.fetch.
		write("index.ts", "const opts: { fetch: F } = host.http;\nF(url);\n");
		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);

		write("plugin.json", manifest({ capabilities: ["httpFetch"] }));
		for (const source of [
			'const h = host.http;\nawait h.fetch("https://example.com");\n',
			'const { fetch } = host.http;\nawait fetch("https://example.com");\n',
		]) {
			write("index.ts", source);
			expect(summary(await runCheckPlugin({ dir })), source).toEqual([[...TESTS_MISSING]]);
		}
	});

	test("checks host calls through optional-call, annotated, cast and semicolon-free alias forms", async () => {
		write("plugin.json", manifest({ capabilities: ["storage"] }));
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		for (const source of [
			'await host.http.fetch?.("https://example.com");\n',
			'const h = host.http;\nawait h.fetch?.("https://example.com");\n',
			'const f = host.http.fetch;\nawait f?.("https://example.com");\n',
			'const h: PluginHttp = host.http;\nawait h.fetch("https://example.com");\n',
			'const h = host.http as PluginHttp;\nawait h.fetch("https://example.com");\n',
			'const h = host.http\nawait h.fetch("https://example.com");\n',
		]) {
			write("index.ts", source);

			const rejected = await runCheckPlugin({ dir });
			expect(summary(rejected), source).toEqual([
				["HOST_CAPABILITY_UNDECLARED", "host.http.fetch requires capability 'httpFetch' which is not declared in plugin.json"],
				[...TESTS_MISSING],
			]);
		}

		write("plugin.json", manifest({ capabilities: ["httpFetch"] }));
		write("index.ts", 'await host.http.fetch?.("https://example.com");\n');
		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);
	});

	test("rejects optional-call, global-object and bracket forms of forbidden APIs", async () => {
		write("plugin.json", manifest({ capabilities: ["storage"] }));
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		const fetchForbidden = "bare fetch( is not allowed; use host.http.fetch (declare httpFetch)";
		const cases: Array<[string, string]> = [
			['await fetch?.("https://example.com");\n', fetchForbidden],
			['await globalThis.fetch("https://example.com");\n', fetchForbidden],
			['await window.fetch("https://example.com");\n', fetchForbidden],
			['await globalThis["fetch"]("https://example.com");\n', fetchForbidden],
			["await window['eval'](\"1\");\n", "eval( is not allowed; use declarative schema nodes"],
			['const fn = new globalThis.Function("return 1");\n', "new Function( is not allowed; use declarative schema nodes"],
			['const env = process["env"];\n', "process.env is not allowed; use host.config"],
			["const env = globalThis.process.env;\n", "process.env is not allowed; use host.config"],
			[
				'const child = Bun["spawn"](["echo"]);\n',
				"Bun.spawn is not allowed; use host.ffmpeg (declare ffmpegRun) or host.http.fetch (declare httpFetch)",
			],
			['const socket = Bun["connect"]({});\n', "Bun.connect is not allowed; use host.http.fetch (declare httpFetch)"],
		];
		for (const [source, message] of cases) {
			write("index.ts", source);

			const rejected = await runCheckPlugin({ dir });
			expect(summary(rejected), source).toEqual([["FORBIDDEN_API", message], [...TESTS_MISSING]]);
		}

		// Lookalikes that are not the forbidden globals stay clean.
		setup();
		for (const source of [
			'await host.http.fetch("https://example.com");\n',
			'await client.fetch("https://example.com");\n',
			"const value = globalThis.fetchUrl;\n",
			"const env = config.process.env;\n",
			"const state = { fetch: 1 };\n",
		]) {
			write("index.ts", source);
			expect(summary(await runCheckPlugin({ dir })), source).toEqual([[...TESTS_MISSING]]);
		}
	});

	test("checks host methods passed as values against the declared capability", async () => {
		write("plugin.json", manifest({ capabilities: ["storage"] }));
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		for (const source of [
			"await items.map(host.http.fetch);\n",
			'await items.map(host.http["fetch"]);\n',
			"const f = host.http.fetch;\nawait items.map(f);\n",
			"const h = host.http;\nawait items.map(h.fetch);\n",
			"await items.map(host.http.fetch.bind(null));\n",
			"await items.map(host.http.fetch as PluginFetch);\n",
			"await items.map(host.http.fetch!);\n",
			"const f = host.http.fetch;\nawait items.map(f as PluginFetch);\n",
		]) {
			write("index.ts", source);

			const rejected = await runCheckPlugin({ dir });
			expect(summary(rejected), source).toEqual([
				["HOST_CAPABILITY_UNDECLARED", "host.http.fetch requires capability 'httpFetch' which is not declared in plugin.json"],
				[...TESTS_MISSING],
			]);
		}

		write("plugin.json", manifest({ capabilities: ["httpFetch"] }));
		for (const source of ["await items.map(host.http.fetch);\n", "await items.map(host.http.fetch as PluginFetch);\n"]) {
			write("index.ts", source);
			expect(summary(await runCheckPlugin({ dir })), source).toEqual([[...TESTS_MISSING]]);
		}

		// A type-only reference does not use the method at runtime.
		write("plugin.json", manifest({ capabilities: ["storage"] }));
		write("index.ts", "type Fetch = typeof host.http.fetch;\n");
		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);
	});

	test("does not treat a host method reference in a test or nullish position as passed-as-value", async () => {
		write("plugin.json", manifest({ capabilities: ["storage"] }));
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		for (const source of [
			"const x = host.http.fetch ?? fallback;\n",
			"if (host.http.fetch) {}\n",
			"if ((host.http.fetch)) {}\n",
			"while (host.http.fetch) {}\n",
			"while (((host.http.fetch))) {}\n",
			"switch (host.http.fetch) {}\n",
			// The `(` after the test's own `)` starts a separate expression.
			"if ((host.http.fetch)) (url)()\n",
		]) {
			write("index.ts", source);
			expect(summary(await runCheckPlugin({ dir })), source).toEqual([[...TESTS_MISSING]]);
		}

		// A parenthesized reference that is then called is still an invocation, however deeply parenthesized.
		for (const source of ["if ((host.http.fetch)(url)) {}\n", "if (((host.http.fetch))()) {}\n"]) {
			write("index.ts", source);
			expect(summary(await runCheckPlugin({ dir })), source).toEqual([
				["HOST_CAPABILITY_UNDECLARED", "host.http.fetch requires capability 'httpFetch' which is not declared in plugin.json"],
				[...TESTS_MISSING],
			]);
		}

		// Handing the method over as a ternary branch value is still a passed-as-value use.
		write("index.ts", "const x = cond ? host.http.fetch : fallback;\n");
		expect(summary(await runCheckPlugin({ dir }))).toEqual([
			["HOST_CAPABILITY_UNDECLARED", "host.http.fetch requires capability 'httpFetch' which is not declared in plugin.json"],
			[...TESTS_MISSING],
		]);
	});

	test("checks host calls through satisfies alias forms", async () => {
		write("plugin.json", manifest({ capabilities: ["storage"] }));
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		for (const source of [
			'const h = host.http satisfies PluginHttp;\nawait h.fetch("https://example.com");\n',
			'const f = host.http.fetch satisfies PluginFetch;\nawait f("https://example.com");\n',
		]) {
			write("index.ts", source);

			const rejected = await runCheckPlugin({ dir });
			expect(summary(rejected), source).toEqual([
				["HOST_CAPABILITY_UNDECLARED", "host.http.fetch requires capability 'httpFetch' which is not declared in plugin.json"],
				[...TESTS_MISSING],
			]);
		}

		write("plugin.json", manifest({ capabilities: ["httpFetch"] }));
		write("index.ts", 'const h = host.http satisfies PluginHttp;\nawait h.fetch("https://example.com");\n');
		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);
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

	test("maps every hook to eventHandler, including the auth and admin hooks, and warns on unknown hooks", async () => {
		const hooks = [
			"beforeArtifactCreate",
			"beforeMediaRecognition",
			"beforeMetadataSave",
			"beforeUserRegister",
			"beforeUserLogin",
			"beforeUserCreate",
			"beforeUserDelete",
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
		write(
			"index.ts",
			"host.hooks.beforeUserLogin(() => undefined);\nhost.hooks.beforeUserDelete(() => undefined);\nhost.hooks.beforeSettingsUpdate(() => undefined);\n",
		);
		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);

		// The hooks namespace stays closed: a hook the SDK does not define is still flagged.
		write("index.ts", "host.hooks.beforeUserTeleport(() => undefined);\n");
		expect(summary(await runCheckPlugin({ dir }))).toEqual([
			["HOST_METHOD_UNKNOWN", "unknown host method 'host.hooks.beforeUserTeleport'; update the checker if this is a supported API"],
			[...TESTS_MISSING],
		]);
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

	test("accepts plugin-relative seasonal event files and rejects traversal paths", async () => {
		setup();
		const uiWithSeasonal = (files: unknown): string =>
			JSON.stringify({ name: "Demo", version: "1.0.0", entry: "./dist/ui/index.js", seasonalEventFiles: files }, null, "\t");

		write("ui.json", uiWithSeasonal(["./events/christmas/event.json"]));
		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);

		for (const files of [
			["../outside.json"],
			["events/../../outside.json"],
			["events/christmas/event.json"],
			["./events/%2e%2e/outside.json"],
			["./events/%2e%2e%2foutside.json"],
			["./events%5coutside.json"],
			["/etc/passwd"],
			"events/christmas/event.json",
			[42],
		]) {
			write("ui.json", uiWithSeasonal(files));

			const report = await runCheckPlugin({ dir });
			expect(summary(report), JSON.stringify(files)).toContainEqual([
				"UI_SEASONAL_EVENT_FILE_INVALID",
				expect.stringContaining("seasonalEventFiles"),
			]);
			expect(report.errors).toBe(1);
		}
	});

	test("rejects schema paths with raw or encoded dot segments", async () => {
		setup();
		const uiWithSchema = (schema: unknown): string =>
			JSON.stringify(
				{
					name: "Demo",
					version: "1.0.0",
					entry: "./dist/ui/index.js",
					pages: [{ id: "main", path: "main", name: "Main", schema }],
				},
				null,
				"\t",
			);

		write("ui.json", uiWithSchema({ data: { report: { path: "/reports/{{context.params.id}}" } }, body: [] }));
		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);

		for (const schema of [
			{ data: { all: { path: "a/./b" } }, body: [] },
			{ data: { all: { path: "/reports/%2e%2e/admin" } }, body: [] },
			{ data: { all: { path: "/reports/%2e%2e%2fadmin" } }, body: [] },
			{ data: { all: { path: "/reports/%2fadmin" } }, body: [] },
			{ data: { all: { path: "/reports/%5cadmin" } }, body: [] },
			{ data: { all: { path: "/reports/.\t./admin" } }, body: [] },
			{ data: { all: { path: "/reports/\uD800" } }, body: [] },
			{ body: [{ type: "button", label: "Run", action: { type: "call", path: "/reports/./all" } }] },
			{ body: [{ type: "button", label: "Run", action: { type: "delete", path: "/reports/%2e%2e/item" } }] },
		]) {
			write("ui.json", uiWithSchema(schema));

			const report = await runCheckPlugin({ dir });
			expect(summary(report), JSON.stringify(schema)).toContainEqual([
				"UI_SCHEMA_PATH_INVALID",
				expect.stringContaining("relative plugin path"),
			]);
			expect(report.errors).toBe(1);
		}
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

	test('rejects a string "false" page nav while accepting boolean false and the user/admin modes', async () => {
		setup();
		const uiWithNav = (nav: unknown): string =>
			JSON.stringify(
				{
					name: "Demo",
					version: "1.0.0",
					entry: "./dist/ui/index.js",
					pages: [{ id: "main", path: "main", name: "Main", tag: "demo-panel", nav }],
				},
				null,
				"\t",
			);

		write("ui.json", uiWithNav("false"));
		expect(summary(await runCheckPlugin({ dir }))).toEqual([
			[...TESTS_MISSING],
			["UI_PAGE_NAV_INVALID", "ui.json pages[0].nav must be 'user', 'admin' or false"],
		]);

		for (const nav of [false, "user", "admin"] as const) {
			write("ui.json", uiWithNav(nav));
			expect(summary(await runCheckPlugin({ dir })), JSON.stringify(nav)).toEqual([[...TESTS_MISSING]]);
		}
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

	test("checks the mirrored ui/package.json version too", async () => {
		setup();
		write("ui/package.json", JSON.stringify({ name: "demo-ui", private: true, version: "1.0.0" }));

		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);

		write("ui/package.json", JSON.stringify({ name: "demo-ui", private: true, version: "1.0.1" }));
		expect(summary(await runCheckPlugin({ dir }))).toEqual([
			[...TESTS_MISSING],
			["VERSION_MISMATCH", "ui/package.json version '1.0.1' does not match plugin.json version '1.0.0'"],
		]);
	});

	test("rejects a changelog heading for a different version", async () => {
		setup();
		write("changelog.md", "# v0.9.0\n\n- Changed something.\n");

		const report = await runCheckPlugin({ dir });

		expect(summary(report)).toEqual([
			["CHANGELOG_VERSION_MISMATCH", "changelog.md must declare '# v1.0.0' (found '# v0.9.0')"],
			[...TESTS_MISSING],
		]);
	});

	test("accepts an '# Unreleased' section above the matching versioned heading and keeps the pending notes", async () => {
		setup();
		const changelog = "# Unreleased\n\n### Features\n\n- Pending change.\n\n# v1.0.0\n\n### Features\n\n- Released change.\n";
		write("changelog.md", changelog);

		const report = await runCheckPlugin({ dir });

		expect(summary(report)).toEqual([[...TESTS_MISSING]]);
		expect(await Bun.file(join(dir, "changelog.md")).text()).toBe(changelog);
	});

	test("rejects an '# Unreleased' section followed by a heading for another version", async () => {
		setup();
		write("changelog.md", "# Unreleased\n\n- Pending change.\n\n# v0.9.0\n");

		const report = await runCheckPlugin({ dir });

		expect(summary(report)).toEqual([
			["CHANGELOG_VERSION_MISMATCH", "changelog.md must declare '# v1.0.0' (found '# v0.9.0')"],
			[...TESTS_MISSING],
		]);
		expect(report.diagnostics.find((diagnostic) => diagnostic.code === "CHANGELOG_VERSION_MISMATCH")?.line).toBe(5);
	});

	test("rejects an '# Unreleased' section with no versioned heading", async () => {
		setup();
		write("changelog.md", "# Unreleased\n\n- Pending change.\n");

		const report = await runCheckPlugin({ dir });

		expect(summary(report)).toEqual([
			["CHANGELOG_VERSION_MISMATCH", "changelog.md must declare '# v1.0.0' below '# Unreleased'"],
			[...TESTS_MISSING],
		]);
	});

	test("accepts a pre-release or build-suffixed changelog heading matching the manifest version", async () => {
		for (const version of ["1.0.0-rc.1", "1.0.0+build.5"]) {
			write("plugin.json", manifest({ version }));
			write("package.json", JSON.stringify({ version }));
			write("index.ts", 'await host.storage.set("key", 1);\n');
			write("changelog.md", `# v${version}\n\n### Features\n\n- Prerelease.\n`);

			const report = await runCheckPlugin({ dir });

			expect(summary(report)).toEqual([[...TESTS_MISSING]]);
		}
	});

	test("rejects a changelog heading whose prerelease suffix differs from the manifest version", async () => {
		write("plugin.json", manifest({ version: "1.0.0-rc.1" }));
		write("package.json", JSON.stringify({ version: "1.0.0-rc.1" }));
		write("index.ts", 'await host.storage.set("key", 1);\n');
		write("changelog.md", "# v1.0.0\n");

		const report = await runCheckPlugin({ dir });

		expect(summary(report)).toEqual([
			["CHANGELOG_VERSION_MISMATCH", "changelog.md must declare '# v1.0.0-rc.1' (found '# v1.0.0')"],
			[...TESTS_MISSING],
		]);
	});

	test("warns when minServerVersion is older than the installed SDK line", async () => {
		const sdkVersion = await installedSdkVersion();
		const [major = 0, minor = 0] = sdkVersion.split(".").map(Number);
		const older = major > 0 ? `${major - 1}.0.0` : "0.0.0";
		setup();
		write("plugin.json", manifest({ minServerVersion: older }));

		const report = await runCheckPlugin({ dir });

		expect(report.ok).toBe(true);
		expect(summary(report)).toEqual([
			[...TESTS_MISSING],
			[
				"MIN_SERVER_VERSION_OLDER",
				`minServerVersion '${older}' is older than the installed SDK line ${major}.${minor} (${sdkVersion}); the plugin may use exports the declared floor does not provide`,
			],
		]);
	});

	test("accepts the same SDK line and still warns when minServerVersion is newer", async () => {
		const sdkVersion = await installedSdkVersion();
		const [major = 0, minor = 0] = sdkVersion.split(".").map(Number);
		setup();
		write("plugin.json", manifest({ minServerVersion: `${major}.${minor}.0` }));

		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);

		const newer = `${major}.${minor + 1}.0`;
		write("plugin.json", manifest({ minServerVersion: newer }));
		expect(summary(await runCheckPlugin({ dir }))).toEqual([
			[...TESTS_MISSING],
			[
				"MIN_SERVER_VERSION_NEWER",
				`minServerVersion '${newer}' is newer than the installed SDK ${sdkVersion}; install a newer SDK or lower the requirement`,
			],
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

	test("unknown host methods in test and spec files are mock hosts, not warnings", () => {
		const collect = (file: string): Diagnostic[] => {
			const diagnostics: Diagnostic[] = [];
			checkSource('host.telemetry.track("page-view");\n', file, new Set<string>(), (diagFile, line, severity, code, message) => {
				diagnostics.push({ file: diagFile, line, severity, code, message });
			});
			return diagnostics;
		};

		for (const file of ["src/widget.test.ts", "src/widget.spec.ts", "src/widget.test.tsx", "src/widget.spec.tsx"]) {
			expect(
				collect(file).filter((diagnostic) => diagnostic.code === "HOST_METHOD_UNKNOWN"),
				file,
			).toEqual([]);
		}
		// The control proves the scanner still reaches the call in a runtime file.
		expect(collect("src/widget.ts").filter((diagnostic) => diagnostic.code === "HOST_METHOD_UNKNOWN")).toHaveLength(1);
	});

	test("accepts .test.tsx and .spec.ts files as tests, like the source scanner does", async () => {
		setup();
		for (const file of ["src/widget.test.tsx", "src/widget.spec.ts", "index.spec.tsx"]) {
			write(file, 'test("plugin works", () => undefined);\n');

			const report = await runCheckPlugin({ dir });
			expect(summary(report), file).toEqual([]);
			expect(report.errors).toBe(0);

			rmSync(join(dir, file), { force: true });
		}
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

	test("stops after a missing manifest instead of scanning sources with no capabilities", async () => {
		write("index.ts", 'await host.storage.set("key", 1);\n');

		const report = await runCheckPlugin({ dir });

		expect(report.diagnostics).toEqual([
			{ file: "plugin.json", line: 1, severity: "error", code: "FILE_MISSING", message: "plugin.json is missing" },
		]);
		expect(report.errors).toBe(1);
		expect(report.ok).toBe(false);
	});

	test("with no dir at a plugin-collection root, checks every plugin under plugins/ and test-plugins/", async () => {
		write("plugins/alpha/plugin.json", manifest());
		write("plugins/alpha/package.json", JSON.stringify({ version: "1.0.0" }));
		write("plugins/alpha/index.ts", 'await host.storage.set("key", 1);\n');
		write("test-plugins/beta/plugin.json", manifest({ capabilities: ["storage"] }));
		write("test-plugins/beta/package.json", JSON.stringify({ version: "1.0.0" }));
		write("test-plugins/beta/index.ts", 'await host.http.fetch("https://example.com");\n');
		// A source file at the collection root is not a plugin and must not be scanned as one.
		write("index.ts", 'const response = await fetch("https://example.com");\n');

		const report = await runCheckPlugin({ cwd: dir });

		expect(report.errors).toBe(1);
		expect(report.warnings).toBe(2);
		expect(report.diagnostics.map((diagnostic) => [diagnostic.file, diagnostic.code])).toEqual([
			["plugins/alpha/plugin.json", "TESTS_MISSING"],
			["test-plugins/beta/index.ts", "HOST_CAPABILITY_UNDECLARED"],
			["test-plugins/beta/plugin.json", "TESTS_MISSING"],
		]);

		// Inside one plugin directory, no dir still checks just that plugin.
		const single = await runCheckPlugin({ cwd: join(dir, "plugins/alpha") });
		expect(single.diagnostics.map((diagnostic) => diagnostic.file)).toEqual(["plugin.json"]);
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

	test("caps hosts, dependencies and conflictsWith at the SDK limits, accepting each list at its cap", async () => {
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		write("index.ts", 'await host.storage.set("key", 1);\n');

		const lists: Array<[string, Record<string, unknown>, Record<string, unknown>, string, string]> = [
			[
				"hosts",
				{ hosts: repeated(50, (index) => `host${index}.example.com`) },
				{ hosts: repeated(51, (index) => `host${index}.example.com`) },
				"MANIFEST_HOSTS_INVALID",
				"manifest hosts has too many entries (max 50)",
			],
			[
				"dependencies",
				{ dependencies: repeated(32, (index) => ({ id: `org.reelvault.dep${index}`, version: "1.0.0" })) },
				{ dependencies: repeated(33, (index) => ({ id: `org.reelvault.dep${index}`, version: "1.0.0" })) },
				"MANIFEST_DEPENDENCY_INVALID",
				"manifest dependencies has too many entries (max 32)",
			],
			[
				"conflictsWith",
				{ conflictsWith: repeated(32, (index) => `org.reelvault.conflict${index}`) },
				{ conflictsWith: repeated(33, (index) => `org.reelvault.conflict${index}`) },
				"MANIFEST_DEPENDENCY_INVALID",
				"manifest conflictsWith has too many entries (max 32)",
			],
		];
		for (const [name, atCap, overCap, code, message] of lists) {
			write("plugin.json", manifest(atCap));
			expect(summary(await runCheckPlugin({ dir })), `${name} at cap`).toEqual([[...TESTS_MISSING]]);

			write("plugin.json", manifest(overCap));
			const over = await runCheckPlugin({ dir });
			expect(summary(over), `${name} over cap`).toContainEqual([code, message]);
			expect(over.errors).toBe(1);
		}
	});

	test("caps permissions at the SDK limit, accepting the boundary count", async () => {
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		write("index.ts", 'await host.storage.set("key", 1);\n');
		const permission = (name: string): { name: string; reason: string } => ({ name, reason: "probe" });
		// Only 29 capabilities exist, so a 32-entry list must repeat 3 of them: the count is
		// accepted at the cap while the duplicates are still refused, one past the cap is not.
		const atCap = [...PLUGIN_CAPABILITIES, ...PLUGIN_CAPABILITIES.slice(0, 3)].map(permission);
		write("plugin.json", manifest({ permissions: atCap }));
		const accepted = await runCheckPlugin({ dir });
		expect(summary(accepted)).not.toContainEqual(["MANIFEST_PERMISSIONS_INVALID", "manifest permissions has too many entries (max 32)"]);
		expect(accepted.errors).toBe(3);

		write("plugin.json", manifest({ permissions: [...atCap, ...PLUGIN_CAPABILITIES.slice(3, 4).map(permission)] }));
		const over = await runCheckPlugin({ dir });
		expect(summary(over)).toContainEqual(["MANIFEST_PERMISSIONS_INVALID", "manifest permissions has too many entries (max 32)"]);
		expect(over.errors).toBe(5);
	});

	test("caps provides and requires at the services limit", async () => {
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		write("index.ts", 'await host.storage.set("key", 1);\n');
		const services = (count: number): Array<{ id: string; version: string }> =>
			repeated(count, (index) => ({ id: `org.reelvault.demo.svc${index}`, version: "1.0.0" }));

		write("plugin.json", manifest({ provides: services(32) }));
		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);

		write("plugin.json", manifest({ provides: services(33) }));
		const overProvides = await runCheckPlugin({ dir });
		expect(summary(overProvides)).toContainEqual([
			"MANIFEST_CONTRIBUTION_INVALID",
			"manifest provides has too many entries (max 32) (provides)",
		]);
		expect(overProvides.errors).toBe(1);

		write("plugin.json", manifest({ requires: services(33) }));
		const overRequires = await runCheckPlugin({ dir });
		expect(summary(overRequires)).toContainEqual([
			"MANIFEST_CONTRIBUTION_INVALID",
			"manifest requires has too many entries (max 32) (requires)",
		]);
		expect(overRequires.errors).toBe(1);
	});

	test("bounds dependency, conflict, service and contribution id and version lengths at the SDK limits", async () => {
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		write("index.ts", 'await host.storage.set("key", 1);\n');
		const id128 = "a".repeat(128);
		const id129 = "a".repeat(129);
		const version64 = "v".repeat(64);
		const version65 = "v".repeat(65);

		write("plugin.json", manifest({ dependencies: [{ id: id128, version: version64 }] }));
		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);

		write("plugin.json", manifest({ dependencies: [{ id: id129, version: "1.0.0" }] }));
		const longDependencyId = await runCheckPlugin({ dir });
		expect(summary(longDependencyId)).toContainEqual([
			"MANIFEST_DEPENDENCY_INVALID",
			"manifest dependencies[0].id must be a valid plugin id",
		]);
		expect(longDependencyId.errors).toBe(1);

		write("plugin.json", manifest({ dependencies: [{ id: "org.reelvault.dep", version: version65 }] }));
		const longDependencyVersion = await runCheckPlugin({ dir });
		expect(summary(longDependencyVersion)).toContainEqual([
			"MANIFEST_DEPENDENCY_INVALID",
			"manifest dependencies[0].version must be a non-empty string",
		]);
		expect(longDependencyVersion.errors).toBe(1);

		write("plugin.json", manifest({ conflictsWith: [id128] }));
		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);

		write("plugin.json", manifest({ conflictsWith: [id129] }));
		const longConflictId = await runCheckPlugin({ dir });
		expect(summary(longConflictId)).toContainEqual([
			"MANIFEST_DEPENDENCY_INVALID",
			`manifest conflictsWith[0] '${id129}' must be a valid plugin id`,
		]);
		expect(longConflictId.errors).toBe(1);

		write("plugin.json", manifest({ provides: [{ id: id128, version: version64 }] }));
		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);

		write("plugin.json", manifest({ provides: [{ id: id129, version: "1.0.0" }] }));
		const longServiceId = await runCheckPlugin({ dir });
		expect(summary(longServiceId)).toContainEqual([
			"MANIFEST_CONTRIBUTION_INVALID",
			"manifest provides[0].id is not a valid service id (provides[0])",
		]);
		expect(longServiceId.errors).toBe(1);

		write("plugin.json", manifest({ provides: [{ id: "org.reelvault.demo.svc", version: version65 }] }));
		const longServiceVersion = await runCheckPlugin({ dir });
		expect(summary(longServiceVersion)).toContainEqual([
			"MANIFEST_CONTRIBUTION_INVALID",
			"manifest provides[0].version must be a non-empty string (provides[0].version)",
		]);
		expect(longServiceVersion.errors).toBe(1);

		write("plugin.json", manifest({ contributes: { operations: [{ id: id128, phase: "before" }] } }));
		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);

		write("plugin.json", manifest({ contributes: { operations: [{ id: id129, phase: "before" }] } }));
		const longOperationId = await runCheckPlugin({ dir });
		expect(summary(longOperationId)).toContainEqual([
			"MANIFEST_CONTRIBUTION_INVALID",
			"manifest contributes.operations[0].id is not a valid operation id (contributes.operations[0])",
		]);
		expect(longOperationId.errors).toBe(1);

		write("plugin.json", manifest({ contributes: { providers: [{ id: id129, kind: "metadata" }] } }));
		const longProviderId = await runCheckPlugin({ dir });
		expect(summary(longProviderId)).toContainEqual([
			"MANIFEST_CONTRIBUTION_INVALID",
			"manifest contributes.providers[0].id is not a valid provider id (contributes.providers[0])",
		]);
		expect(longProviderId.errors).toBe(1);

		write("plugin.json", manifest({ contributes: { events: [id129] } }));
		const longEventId = await runCheckPlugin({ dir });
		expect(summary(longEventId)).toContainEqual([
			"MANIFEST_CONTRIBUTION_INVALID",
			`manifest contributes.events entry '${id129}' is longer than 128 characters (contributes.events)`,
		]);
		expect(longEventId.errors).toBe(1);

		const host253 = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(61)}`;
		write("plugin.json", manifest({ hosts: [host253] }));
		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);

		const host254 = `${host253}d`;
		write("plugin.json", manifest({ hosts: [host254] }));
		const longHost = await runCheckPlugin({ dir });
		expect(summary(longHost)).toContainEqual([
			"MANIFEST_HOST_INVALID",
			`manifest hosts[0] '${host254}' must be a plain http(s) host without wildcard or path`,
		]);
		expect(longHost.errors).toBe(1);
	});

	test("reports a quota bound as greater than zero, not from zero", async () => {
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		write("index.ts", 'await host.storage.set("key", 1);\n');
		write("plugin.json", manifest({ quotas: { storageBytes: 0 } }));

		const report = await runCheckPlugin({ dir });

		expect(summary(report)).toContainEqual([
			"MANIFEST_QUOTA_INVALID",
			"manifest quotas.storageBytes must be a number greater than 0 and at most 1073741824",
		]);
		expect(report.errors).toBe(1);
	});

	test("rejects CSP sources carrying a path, non-string sources and empty directives", async () => {
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		write("index.ts", 'await host.storage.set("key", 1);\n');

		write("plugin.json", manifest({ csp: { "img-src": ["https://example.com/logo.png"] } }));
		const withPath = await runCheckPlugin({ dir });
		expect(summary(withPath)).toContainEqual([
			"MANIFEST_CSP_INVALID",
			"manifest csp.img-src[0] 'https://example.com/logo.png' is not a valid CSP source",
		]);
		expect(withPath.errors).toBe(1);

		write("plugin.json", manifest({ csp: { "img-src": [7] } }));
		const nonString = await runCheckPlugin({ dir });
		expect(summary(nonString)).toContainEqual(["MANIFEST_CSP_INVALID", "manifest csp.img-src[0] '7' is not a valid CSP source"]);
		expect(nonString.errors).toBe(1);

		write("plugin.json", manifest({ csp: { "img-src": [] } }));
		const empty = await runCheckPlugin({ dir });
		expect(summary(empty)).toContainEqual(["MANIFEST_CSP_INVALID", "manifest csp.img-src must contain at least one source"]);
		expect(empty.errors).toBe(1);

		write("plugin.json", manifest({ csp: { "img-src": "https://example.com" } }));
		const nonArray = await runCheckPlugin({ dir });
		expect(summary(nonArray)).toContainEqual(["MANIFEST_CSP_INVALID", "manifest csp.img-src must be an array of non-empty strings"]);
		expect(nonArray.errors).toBe(1);
	});

	test("caps total CSP sources across directives at the SDK limit, accepting the boundary", async () => {
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		write("index.ts", 'await host.storage.set("key", 1);\n');
		const sources = repeated(PLUGIN_CSP_MAX_SOURCES + 1, (index) => `https://cdn${index}.example.com`);
		const split = (count: number): Record<string, unknown> => ({
			"img-src": sources.slice(0, 30),
			"media-src": sources.slice(30, count),
		});

		write("plugin.json", manifest({ csp: split(PLUGIN_CSP_MAX_SOURCES) }));
		expect(summary(await runCheckPlugin({ dir }))).toEqual([[...TESTS_MISSING]]);

		write("plugin.json", manifest({ csp: split(PLUGIN_CSP_MAX_SOURCES + 1) }));
		const over = await runCheckPlugin({ dir });
		expect(summary(over)).toContainEqual([
			"MANIFEST_CSP_INVALID",
			`manifest csp has too many sources in total (max ${PLUGIN_CSP_MAX_SOURCES})`,
		]);
		expect(over.errors).toBe(1);
	});

	test("agrees with the SDK manifest validator on a shared valid/invalid corpus", async () => {
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		write("index.ts", 'await host.storage.set("key", 1);\n');
		const [sdkMajor = 0, sdkMinor = 0] = (await installedSdkVersion()).split(".").map(Number);

		const valid: Array<[string, Record<string, unknown>]> = [
			[
				"kitchen-sink v2",
				{
					apiVersion: 2,
					permissions: [
						{ name: "httpFetch", reason: "fetch artwork" },
						{ name: "storage", reason: "persist settings" },
					],
					description: "Demo plugin",
					homepage: "https://example.com/plugins/demo",
					license: "MIT",
					minServerVersion: `${sdkMajor}.${sdkMinor}.0`,
					csp: { "img-src": ["https://images.example.com"] },
					isolation: "in-process",
					contributes: {
						operations: [{ id: "search.query", phase: "before", priority: 10 }],
						events: ["media.added"],
						providers: [{ id: "demo.metadata", kind: "metadata" }],
						routes: [{ method: "GET", path: "/demo/items", access: "user" }],
						jobs: ["demo.sync"],
						ui: "./ui.js",
						services: [{ id: "demo.service", version: "1.0.0" }],
					},
					dependencies: [{ id: "org.reelvault.base", version: "1.0.0" }],
					conflictsWith: ["org.reelvault.other"],
					provides: [{ id: "demo.service", version: "1.0.0" }],
					requires: [{ id: "other.service", version: "1.0.0" }],
					hosts: ["example.com"],
					quotas: { storageBytes: 1024 },
					checksum: `sha256-${"a".repeat(64)}`,
				},
			],
		];
		const invalid: Array<[string, Record<string, unknown>]> = [
			["bad id", { id: "bad id" }],
			["unknown capability", { capabilities: ["storage", "telepathy"] }],
			["duplicate capability", { capabilities: ["storage", "storage"] }],
			["wildcard host", { hosts: ["*.example.com"] }],
			["host with path", { hosts: ["example.com/api"] }],
			["zero quota", { quotas: { storageBytes: 0 } }],
			["bad checksum", { checksum: "sha256-xyz" }],
			["bad signature", { signature: "short" }],
			["unsupported isolation", { isolation: "process" }],
			["unsupported apiVersion", { apiVersion: 3 }],
			["v2 missing permission", { apiVersion: 2, permissions: [{ name: "httpFetch", reason: "fetch" }] }],
			[
				"dependency also conflict",
				{ dependencies: [{ id: "org.reelvault.base", version: "1.0.0" }], conflictsWith: ["org.reelvault.base"] },
			],
			["bad operation phase", { contributes: { operations: [{ id: "search.query", phase: "during" }] } }],
			["bad provider kind", { contributes: { providers: [{ id: "demo.metadata", kind: "telemetry" }] } }],
			["bad route access", { contributes: { routes: [{ method: "GET", path: "/demo", access: "guest" }] } }],
			["csp source with path", { csp: { "img-src": ["https://example.com/logo.png"] } }],
			["csp over source cap", { csp: { "img-src": repeated(PLUGIN_CSP_MAX_SOURCES + 1, (index) => `https://cdn${index}.example.com`) } }],
		];

		for (const [label, overrides] of valid) {
			const document = JSON.parse(manifest(overrides)) as Record<string, unknown>;
			expect(validateManifestDocument(document), label).toEqual([]);
			write("plugin.json", manifest(overrides));
			expect(summary(await runCheckPlugin({ dir })), label).toEqual([[...TESTS_MISSING]]);
		}
		for (const [label, overrides] of invalid) {
			const document = { ...(JSON.parse(manifest(overrides)) as Record<string, unknown>) };
			expect(validateManifestDocument(document).length, label).toBeGreaterThan(0);
			write("plugin.json", manifest(overrides));
			const report = await runCheckPlugin({ dir });
			expect(report.errors, label).toBeGreaterThan(0);
			// No double-reporting: no two diagnostics share code+message.
			const seen = new Set(summary(report).map(([code, message]) => `${code} ${message}`));
			expect(seen.size, label).toBe(summary(report).length);
		}
	});

	test("keeps checker-stricter author rules the SDK intentionally does not enforce", async () => {
		write("package.json", JSON.stringify({ version: "1.0.0" }));
		write("index.ts", 'await host.storage.set("key", 1);\n');

		// The server accepts any non-empty route method; the author checker
		// keeps restricting contributed routes to PLUGIN_HTTP_METHODS.
		const stricter: Array<[string, Record<string, unknown>]> = [
			["non-semver version", { version: "banana" }],
			["entry traversing above the plugin", { entry: "./../evil.ts" }],
			["route method outside PLUGIN_HTTP_METHODS", { contributes: { routes: [{ method: "FETCH", path: "/demo", access: "user" }] } }],
			[
				"duplicate contributes.services entry",
				{
					contributes: {
						services: [
							{ id: "demo.service", version: "1.0.0" },
							{ id: "demo.service", version: "1.0.0" },
						],
					},
				},
			],
		];
		for (const [label, overrides] of stricter) {
			const document = JSON.parse(manifest(overrides)) as Record<string, unknown>;
			// package.json version sync is a checker rule too, so a non-semver
			// manifest version is checked without the fixture package.json.
			expect(validateManifestDocument(document), label).toEqual([]);
			write("plugin.json", manifest(overrides));
			const report = await runCheckPlugin({ dir });
			expect(report.errors, label).toBeGreaterThan(0);
		}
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
