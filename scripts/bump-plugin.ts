#!/usr/bin/env bun
/**
 * Bumps one plugin's release version everywhere it is mirrored.
 *
 * Usage: bun scripts/bump-plugin.ts <plugin-dir> <version> [--write]
 *
 * Rewrites the `version` field of plugin.json, package.json, ui.json and
 * ui/package.json (each when present) and promotes the changelog heading. The
 * changelog must already carry the new version's section: an existing
 * `# v<version>` heading, or a leading `# Unreleased` section whose notes are
 * renamed to it. The script never invents changelog prose; it refuses instead.
 * Dry-run by default, `--write` applies the plan.
 */
import { join, resolve } from "node:path";

import { errorMessage, isRecord, isSemver } from "./lib/check-plugin/common";

const USAGE = "Usage: bun scripts/bump-plugin.ts <plugin-dir> <version> [--write]";

/** Files that mirror the manifest version; ui ones exist only for plugins with a UI. */
const VERSION_FILES = ["plugin.json", "package.json", "ui.json", "ui/package.json"] as const;
const CHANGELOG_FILE = "changelog.md";
const VERSION_FIELD_PATTERN = /^([ \t]*)"version"(\s*:\s*)"([^"]*)"/;
const UNRELEASED_HEADING = "# Unreleased";
const NON_EMPTY_LINE_PATTERN = /\S/;

export interface ParsedArgs {
	readonly dir: string | undefined;
	readonly version: string | undefined;
	readonly write: boolean;
	readonly help: boolean;
	readonly error: string | undefined;
}

export function parseArgs(args: readonly string[]): ParsedArgs {
	const positional: string[] = [];
	let write = false;
	let help = false;

	for (const arg of args) {
		if (arg === "--write") {
			write = true;
			continue;
		}
		if (arg === "--help" || arg === "-h") {
			help = true;
			continue;
		}
		if (arg.startsWith("--")) return { dir: positional[0], version: positional[1], write, help, error: `unknown argument '${arg}'` };
		positional.push(arg);
	}
	if (positional.length > 2)
		return { dir: positional[0], version: positional[1], write, help, error: `unexpected argument '${positional[2]}'` };

	return { dir: positional[0], version: positional[1], write, help, error: undefined };
}

export interface VersionRewrite {
	/** Current version value. */
	readonly from: string;
	/** Full file text with the top-level version field replaced. */
	readonly text: string;
}

/**
 * Replaces the top-level `version` string of a JSON document without
 * reformatting it: the field is located on its own line at the shallowest
 * indentation, so inline arrays and key order survive. Nested `version` fields
 * (service contracts, dependencies) sit deeper and are never touched.
 */
export function rewriteVersionField(text: string, file: string, version: string): VersionRewrite {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw new Error(`${file} is not valid JSON: ${errorMessage(error)}`, { cause: error });
	}
	if (!isRecord(parsed)) throw new Error(`${file} must contain a JSON object`);
	const current = parsed.version;
	if (typeof current !== "string" || current.length === 0) throw new Error(`${file} has no string 'version' field`);

	const lines = text.split("\n");
	let target: number | undefined;
	let targetIndent = Number.POSITIVE_INFINITY;
	for (let index = 0; index < lines.length; index += 1) {
		const match = VERSION_FIELD_PATTERN.exec(lines[index] ?? "");
		if (match === null || match[3] !== current) continue;
		const indent = match[1].length;
		if (indent < targetIndent) {
			target = index;
			targetIndent = indent;
		} else if (indent === targetIndent) throw new Error(`${file} declares more than one version field at the same depth`);
	}
	if (target === undefined) throw new Error(`${file} keeps 'version' off its own line; cannot rewrite it safely`);

	lines[target] = (lines[target] ?? "").replace(
		VERSION_FIELD_PATTERN,
		(_match, indent: string, separator: string) => `${indent}"version"${separator}"${version}"`,
	);

	return { from: current, text: lines.join("\n") };
}

export type ChangelogChange =
	| { readonly kind: "rename"; readonly from: string; readonly to: string; readonly text: string }
	| { readonly kind: "already"; readonly heading: string };

/**
 * Plans the changelog heading change without writing notes. An existing
 * `# v<version>` heading always wins; otherwise a leading `# Unreleased`
 * section is promoted (its notes are the new version's notes). Anything else
 * refuses: the author writes the prose, the script only renames the heading.
 */
export function planChangelogChange(text: string, version: string): ChangelogChange {
	const heading = `# v${version}`;
	const lines = text.split("\n");
	if (lines.some((line) => line.trim() === heading)) return { kind: "already", heading };

	const firstHeading = lines.findIndex((line) => line.trim().startsWith("# "));
	if (firstHeading === -1 || (lines[firstHeading] ?? "").trim() !== UNRELEASED_HEADING)
		throw new Error(
			`${CHANGELOG_FILE} has no '${heading}' section and no leading '${UNRELEASED_HEADING}' to promote; write the notes first`,
		);

	let hasNotes = false;
	for (let index = firstHeading + 1; index < lines.length; index += 1) {
		const line = lines[index] ?? "";
		if (line.trim().startsWith("# ")) break;
		if (NON_EMPTY_LINE_PATTERN.test(line)) hasNotes = true;
	}
	if (!hasNotes) throw new Error(`${CHANGELOG_FILE} '${UNRELEASED_HEADING}' section is empty; write the notes first`);

	lines[firstHeading] = heading;
	return { kind: "rename", from: UNRELEASED_HEADING, to: heading, text: lines.join("\n") };
}

export interface PlannedWrite {
	/** Path relative to the plugin directory. */
	readonly file: string;
	readonly from: string;
	readonly to: string;
	readonly text: string;
}

export interface BumpPlan {
	readonly dir: string;
	readonly version: string;
	readonly writes: readonly PlannedWrite[];
	readonly changelog: ChangelogChange;
}

export async function planBump(pluginDir: string, version: string): Promise<BumpPlan> {
	if (!isSemver(version)) throw new Error(`'${version}' is not a semantic version`);
	const dir = resolve(pluginDir);
	if (!(await Bun.file(join(dir, "plugin.json")).exists())) throw new Error(`${dir} has no plugin.json`);

	const writes: PlannedWrite[] = [];
	for (const file of VERSION_FILES) {
		const handle = Bun.file(join(dir, file));
		if (!(await handle.exists())) continue;
		const rewrite = rewriteVersionField(await handle.text(), file, version);
		if (rewrite.from !== version) writes.push({ file, from: rewrite.from, to: version, text: rewrite.text });
	}

	const changelog = Bun.file(join(dir, CHANGELOG_FILE));
	if (!(await changelog.exists())) throw new Error(`${dir} has no ${CHANGELOG_FILE}; write the '# v${version}' section first`);
	const changelogChange = planChangelogChange(await changelog.text(), version);

	return { dir, version, writes, changelog: changelogChange };
}

export async function applyBump(plan: BumpPlan): Promise<void> {
	for (const write of plan.writes) await Bun.write(join(plan.dir, write.file), write.text);
	if (plan.changelog.kind === "rename") await Bun.write(join(plan.dir, CHANGELOG_FILE), plan.changelog.text);
}

export function formatPlan(plan: BumpPlan): string {
	if (plan.writes.length === 0 && plan.changelog.kind === "already") return `already at ${plan.version}`;

	const lines = plan.writes.map((write) => `${write.file.padEnd(16)} ${write.from} -> ${write.to}`);
	lines.push(
		plan.changelog.kind === "rename"
			? `${CHANGELOG_FILE.padEnd(16)} '${plan.changelog.from}' -> '${plan.changelog.to}'`
			: `${CHANGELOG_FILE.padEnd(16)} already has '${plan.changelog.heading}'`,
	);

	return lines.join("\n");
}

if (import.meta.main) {
	const parsed = parseArgs(process.argv.slice(2));
	if (parsed.error !== undefined) {
		console.error(`bump-plugin: ${parsed.error}\n${USAGE}`);
		process.exit(2);
	}
	if (parsed.help) {
		console.log(USAGE);
		process.exit(0);
	}
	const { dir, version } = parsed;
	if (dir === undefined || version === undefined) {
		console.error(`bump-plugin: <plugin-dir> and <version> are required\n${USAGE}`);
		process.exit(2);
	}

	try {
		const plan = await planBump(dir, version);
		console.log(formatPlan(plan));
		if (parsed.write) {
			await applyBump(plan);
			console.log("applied");
		} else {
			console.log("(dry run; pass --write to apply)");
		}
	} catch (error) {
		console.error(`bump-plugin: ${errorMessage(error)}`);
		process.exit(1);
	}
}
