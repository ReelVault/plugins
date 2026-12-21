#!/usr/bin/env bun
/**
 * Reusable author-facing plugin checker.
 *
 * Usage: bun run check-plugin [--dir <plugin-dir>] [--json] [--strict-tests]
 * With no `--dir`: inside a plugin directory (one holding `plugin.json`) only
 * that plugin is checked; in a directory holding `plugins/` and/or
 * `test-plugins/` every plugin under them is checked; anywhere else the
 * missing `plugin.json` is reported and the check stops there. Diagnostics
 * are printed as `file:line code: message`; errors exit 1, warnings alone
 * exit 0.
 */
import { readdir, stat } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";

import { changelogVersionProblem } from "./lib/check-plugin/changelog";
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
import { checkSources, sourceFiles, TEST_FILE_PATTERN } from "./lib/check-plugin/source";
import { checkUi } from "./lib/check-plugin/ui";

const USAGE = "Usage: bun run check-plugin [--dir <plugin-dir>] [--json] [--strict-tests]";
const SEMVER_LINE_PATTERN = /^(\d+)\.(\d+)\./;

/** Collections a no-`--dir` run at the repository root scans, beside the single-plugin cwd case. */
const PLUGIN_ROOTS = ["plugins", "test-plugins"] as const;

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
	const baseDir = resolve(options.cwd ?? process.cwd());
	const pluginDir = resolve(baseDir, options.dir ?? ".");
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
		return toReport(diagnostics);
	}

	// No explicit directory and no manifest here: at a collection root (this
	// repository) check every plugin under plugins/ and test-plugins/ instead
	// of scanning the whole tree as one capability-less plugin.
	if (options.dir === undefined && !(await Bun.file(join(pluginDir, "plugin.json")).exists())) {
		const pluginDirs = await discoverPluginDirs(pluginDir);
		if (pluginDirs.length > 0) return runCheckOnPluginDirs(baseDir, pluginDirs, options);
	}

	const manifestDoc = await readJsonDocument(join(pluginDir, "plugin.json"), "plugin.json", add);
	// Without a readable manifest there are no declared capabilities to check
	// sources against; report the manifest problem alone instead of cascading.
	if (manifestDoc === undefined) return toReport(diagnostics);
	const manifest = checkManifest(manifestDoc, add);
	const uiDoc = await readJsonDocument(join(pluginDir, "ui.json"), "ui.json", add, false);
	if (uiDoc !== undefined) checkUi(uiDoc, manifest, add);

	await checkVersionSync(pluginDir, manifest, add);
	await checkChangelog(pluginDir, manifest, add);
	await checkMinServerVersion(pluginDir, manifest, add);
	await checkSources(pluginDir, manifest.capabilities, add);
	await checkTests(pluginDir, options.strictTests === true, add);

	return toReport(diagnostics);
}

function toReport(diagnostics: readonly Diagnostic[]): CheckReport {
	const sorted = sortDiagnostics(diagnostics);
	const errors = sorted.filter((diagnostic) => diagnostic.severity === "error").length;

	return { ok: errors === 0, errors, warnings: sorted.length - errors, diagnostics: sorted };
}

/** Plugin directories (as `plugins/<id>` paths relative to `baseDir`) holding a manifest, in name order. */
async function discoverPluginDirs(baseDir: string): Promise<string[]> {
	const dirs: string[] = [];
	for (const root of PLUGIN_ROOTS) {
		let names: string[];
		try {
			names = await readdir(join(baseDir, root));
		} catch {
			continue;
		}
		for (const name of names.toSorted()) {
			const dir = `${root}/${name}`;
			let isDirectory = false;
			try {
				isDirectory = (await stat(join(baseDir, dir))).isDirectory();
			} catch {
				isDirectory = false;
			}
			if (!isDirectory) continue;
			if (await Bun.file(join(baseDir, dir, "plugin.json")).exists()) dirs.push(dir);
		}
	}

	return dirs;
}

/** Checks each discovered plugin and merges the reports, prefixing files with the plugin path. */
async function runCheckOnPluginDirs(baseDir: string, pluginDirs: readonly string[], options: CheckOptions): Promise<CheckReport> {
	const diagnostics: Diagnostic[] = [];
	for (const dir of pluginDirs) {
		const report = await runCheckPlugin({ dir, cwd: baseDir, strictTests: options.strictTests });
		for (const diagnostic of report.diagnostics)
			diagnostics.push(isAbsolute(diagnostic.file) ? diagnostic : { ...diagnostic, file: `${dir}/${diagnostic.file}` });
	}

	return toReport(diagnostics);
}

async function checkVersionSync(
	pluginDir: string,
	manifest: { readonly version: string | undefined } | undefined,
	add: ReturnType<typeof createAdd>,
): Promise<void> {
	if (manifest?.version === undefined) return;
	await checkVersionFile(pluginDir, "package.json", manifest.version, add);
	// The UI package is private and never published, but it mirrors the plugin
	// release too: one bump command keeps every manifest on the same version.
	await checkVersionFile(pluginDir, join("ui", "package.json"), manifest.version, add);
}

async function checkVersionFile(pluginDir: string, file: string, pluginVersion: string, add: ReturnType<typeof createAdd>): Promise<void> {
	const doc = await readJsonDocument(join(pluginDir, file), file, add, false);
	if (doc === undefined) return;

	const version = doc.value.version;
	if (typeof version !== "string") {
		add(file, jsonLine(doc.text, ["version"]), "error", "VERSION_MISMATCH", `${file} version must be a non-empty string`);
		return;
	}
	if (version !== pluginVersion)
		add(
			file,
			jsonLine(doc.text, ["version"]),
			"error",
			"VERSION_MISMATCH",
			`${file} version '${version}' does not match plugin.json version '${pluginVersion}'`,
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

	const problem = changelogVersionProblem(await handle.text(), manifest.version);
	if (problem !== undefined) add("changelog.md", problem.line, "error", "CHANGELOG_VERSION_MISMATCH", problem.message);
}

async function checkMinServerVersion(
	pluginDir: string,
	manifest: { readonly minServerVersion: string | undefined } | undefined,
	add: ReturnType<typeof createAdd>,
): Promise<void> {
	if (manifest?.minServerVersion === undefined) return;
	const sdkVersion = await installedSdkVersion();
	if (sdkVersion === undefined) return;

	const line = jsonLine(await pluginManifestText(pluginDir), ["minServerVersion"]);
	const order = compareSemver(manifest.minServerVersion, sdkVersion);
	if (order !== undefined && order > 0)
		add(
			"plugin.json",
			line,
			"warning",
			"MIN_SERVER_VERSION_NEWER",
			`minServerVersion '${manifest.minServerVersion}' is newer than the installed SDK ${sdkVersion}; install a newer SDK or lower the requirement`,
		);

	// The SDK is latest-only: a plugin built against this line may call exports
	// an older declared floor does not provide, so flag a floor on an older line.
	const floor = semverLine(manifest.minServerVersion);
	const installed = semverLine(sdkVersion);
	if (floor !== undefined && installed !== undefined && compareLines(floor, installed) < 0)
		add(
			"plugin.json",
			line,
			"warning",
			"MIN_SERVER_VERSION_OLDER",
			`minServerVersion '${manifest.minServerVersion}' is older than the installed SDK line ${installed[0]}.${installed[1]} (${sdkVersion}); the plugin may use exports the declared floor does not provide`,
		);
}

/** Major.minor release line of a semver, e.g. [1, 6] for 1.6.1. */
function semverLine(version: string): readonly [number, number] | undefined {
	const match = SEMVER_LINE_PATTERN.exec(version);
	if (match === null) return undefined;

	return [Number(match[1]), Number(match[2])];
}

function compareLines(left: readonly [number, number], right: readonly [number, number]): number {
	if (left[0] !== right[0]) return left[0] - right[0];

	return left[1] - right[1];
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
	if (files.some((path) => TEST_FILE_PATTERN.test(basename(path)))) return;

	add(
		"plugin.json",
		1,
		strict ? "error" : "warning",
		"TESTS_MISSING",
		"no *.test.ts, *.test.tsx, *.spec.ts or *.spec.tsx found next to the plugin or in its test folder",
	);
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
