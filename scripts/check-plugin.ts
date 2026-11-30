#!/usr/bin/env bun
/**
 * Reusable author-facing plugin checker.
 *
 * Usage: bun run check-plugin [--dir <plugin-dir>] [--json] [--strict-tests]
 * Default directory is the current working directory. Diagnostics are printed
 * as `file:line code: message`; errors exit 1, warnings alone exit 0.
 */
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
	compareSemver,
	createAdd,
	type Diagnostic,
	formatDiagnostic,
	isRecord,
	jsonLine,
	readJsonDocument,
	sortDiagnostics,
} from "./lib/check-plugin/common";
import { checkManifest } from "./lib/check-plugin/manifest";
import { checkSources, sourceFiles } from "./lib/check-plugin/source";
import { checkUi } from "./lib/check-plugin/ui";

const USAGE = "Usage: bun run check-plugin [--dir <plugin-dir>] [--json] [--strict-tests]";
const LINE_SPLIT_PATTERN = /\r?\n/;

export interface CheckOptions {
	readonly dir?: string | undefined;
	readonly json?: boolean | undefined;
	readonly strictTests?: boolean | undefined;
	readonly cwd?: string | undefined;
}

export interface CheckReport {
	readonly ok: boolean;
	readonly errors: number;
	readonly warnings: number;
	readonly diagnostics: readonly Diagnostic[];
}

interface ParsedArgs extends CheckOptions {
	readonly help: boolean;
	readonly error: string | undefined;
}

export function parseArgs(args: readonly string[]): ParsedArgs {
	let dir: string | undefined;
	let json = false;
	let strictTests = false;
	let help = false;

	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === "--dir") {
			if (index + 1 >= args.length || args[index + 1].startsWith("--"))
				return { dir, json, strictTests, help, error: "--dir requires a path" };
			dir = args[index + 1];
			index += 1;
			continue;
		}
		if (arg.startsWith("--dir=")) {
			dir = arg.slice("--dir=".length);
			continue;
		}
		if (arg === "--json") {
			json = true;
			continue;
		}
		if (arg === "--strict-tests") {
			strictTests = true;
			continue;
		}
		if (arg === "--help" || arg === "-h") {
			help = true;
			continue;
		}

		return { dir, json, strictTests, help, error: `unknown argument '${arg}'` };
	}

	return { dir, json, strictTests, help, error: undefined };
}

export async function runCheckPlugin(options: CheckOptions = {}): Promise<CheckReport> {
	const pluginDir = resolve(options.cwd ?? process.cwd(), options.dir ?? ".");
	const diagnostics: Diagnostic[] = [];
	const add = createAdd(diagnostics);

	let isDirectory = false;
	try {
		isDirectory = (await stat(pluginDir)).isDirectory();
	} catch {
		isDirectory = false;
	}
	if (!isDirectory) {
		add(pluginDir, 1, "error", "PLUGIN_DIR_MISSING", `plugin directory '${pluginDir}' does not exist`);
		return { ok: false, errors: 1, warnings: 0, diagnostics: sortDiagnostics(diagnostics) };
	}

	const manifestDoc = await readJsonDocument(join(pluginDir, "plugin.json"), "plugin.json", add);
	const manifest = manifestDoc === undefined ? undefined : checkManifest(manifestDoc, add);
	const uiDoc = await readJsonDocument(join(pluginDir, "ui.json"), "ui.json", add, false);
	if (uiDoc !== undefined) checkUi(uiDoc, manifest, add);

	await checkVersionSync(pluginDir, manifest, add);
	await checkChangelog(pluginDir, manifest, add);
	await checkMinServerVersion(pluginDir, manifest, add);
	await checkSources(pluginDir, manifest?.capabilities ?? [], add);
	await checkTests(pluginDir, options.strictTests === true, add);

	const sorted = sortDiagnostics(diagnostics);
	const errors = sorted.filter((diagnostic) => diagnostic.severity === "error").length;
	const warnings = sorted.length - errors;

	return { ok: errors === 0, errors, warnings, diagnostics: sorted };
}

async function checkVersionSync(
	pluginDir: string,
	manifest: { readonly version: string | undefined } | undefined,
	add: ReturnType<typeof createAdd>,
): Promise<void> {
	if (manifest?.version === undefined) return;
	const pkgDoc = await readJsonDocument(join(pluginDir, "package.json"), "package.json", add, false);
	if (pkgDoc === undefined) return;

	const version = pkgDoc.value.version;
	if (typeof version !== "string") {
		add("package.json", jsonLine(pkgDoc.text, ["version"]), "error", "VERSION_MISMATCH", "package.json version must be a non-empty string");
		return;
	}
	if (version !== manifest.version)
		add(
			"package.json",
			jsonLine(pkgDoc.text, ["version"]),
			"error",
			"VERSION_MISMATCH",
			`package.json version '${version}' does not match plugin.json version '${manifest.version}'`,
		);
}

async function checkChangelog(
	pluginDir: string,
	manifest: { readonly version: string | undefined } | undefined,
	add: ReturnType<typeof createAdd>,
): Promise<void> {
	if (manifest?.version === undefined) return;
	const handle = Bun.file(join(pluginDir, "changelog.md"));
	if (!(await handle.exists())) return;

	const firstLine = (await handle.text()).split(LINE_SPLIT_PATTERN)[0] ?? "";
	const expected = `# v${manifest.version}`;
	if (firstLine !== expected)
		add("changelog.md", 1, "error", "CHANGELOG_VERSION_MISMATCH", `changelog.md first line must be '${expected}' (found '${firstLine}')`);
}

async function checkMinServerVersion(
	pluginDir: string,
	manifest: { readonly minServerVersion: string | undefined } | undefined,
	add: ReturnType<typeof createAdd>,
): Promise<void> {
	if (manifest?.minServerVersion === undefined) return;
	const sdkVersion = await installedSdkVersion();
	if (sdkVersion === undefined) return;

	const order = compareSemver(manifest.minServerVersion, sdkVersion);
	if (order !== undefined && order > 0)
		add(
			"plugin.json",
			jsonLine(await pluginManifestText(pluginDir), ["minServerVersion"]),
			"warning",
			"MIN_SERVER_VERSION_NEWER",
			`minServerVersion '${manifest.minServerVersion}' is newer than the installed SDK ${sdkVersion}; install a newer SDK or lower the requirement`,
		);
}

/** Reads the SDK's own version instead of pinning it in the checker. */
async function installedSdkVersion(): Promise<string | undefined> {
	try {
		const loaded: unknown = (await import("@reelvault/sdk/package.json")).default;
		if (isRecord(loaded) && typeof loaded.version === "string") return loaded.version;
	} catch {
		return undefined;
	}

	return undefined;
}

function pluginManifestText(pluginDir: string): Promise<string> {
	return Bun.file(join(pluginDir, "plugin.json")).text();
}

async function checkTests(pluginDir: string, strict: boolean, add: ReturnType<typeof createAdd>): Promise<void> {
	const files = await sourceFiles(pluginDir, pluginDir);
	if (files.some((path) => path.endsWith(".test.ts"))) return;

	add("plugin.json", 1, strict ? "error" : "warning", "TESTS_MISSING", "no *.test.ts found next to the plugin or in its test folder");
}

export function formatReport(report: CheckReport, json: boolean): string {
	if (json)
		return JSON.stringify(
			{
				ok: report.ok,
				errors: report.errors,
				warnings: report.warnings,
				diagnostics: report.diagnostics,
			},
			null,
			"\t",
		);

	return [...report.diagnostics.map(formatDiagnostic), `${report.errors} error(s), ${report.warnings} warning(s)`].join("\n");
}

if (import.meta.main) {
	const parsed = parseArgs(process.argv.slice(2));
	if (parsed.error !== undefined) {
		console.error(`check-plugin: ${parsed.error}\n${USAGE}`);
		process.exit(2);
	}
	if (parsed.help) {
		console.log(USAGE);
		process.exit(0);
	}

	const report = await runCheckPlugin(parsed);
	console.log(formatReport(report, parsed.json === true));
	process.exit(report.ok ? 0 : 1);
}
