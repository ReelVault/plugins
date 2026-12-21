import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseChangelogHeading } from "./lib/check-plugin/changelog";

const PLUGINS_ROOT = join(import.meta.dir, "..", "plugins");

/** The version a manifest declares, or undefined when the file or field is missing. */
async function declaredVersion(path: string): Promise<string | undefined> {
	const file = Bun.file(path);
	if (!(await file.exists())) return undefined;

	const parsed: unknown = JSON.parse(await file.text());
	const version = typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "version") : undefined;

	return typeof version === "string" ? version : undefined;
}

/**
 * The version in the first versioned changelog heading, e.g. `# v1.0.3`. A changelog may lead
 * with `# Unreleased`: that documents pending work, it does not rename the released version.
 * Parsed by the checker's shared parser, so pre-release/build headings match here too.
 */
async function changelogVersion(path: string): Promise<string | undefined> {
	const file = Bun.file(path);
	if (!(await file.exists())) return undefined;

	return parseChangelogHeading(await file.text()).version;
}

describe("plugin manifest versions", () => {
	test("ui.json and plugin.json of every plugin declare the same version", async () => {
		const mismatches: string[] = [];

		for (const name of await readdir(PLUGINS_ROOT)) {
			const pluginVersion = await declaredVersion(join(PLUGINS_ROOT, name, "plugin.json"));
			const uiVersion = await declaredVersion(join(PLUGINS_ROOT, name, "ui.json"));
			if (pluginVersion === undefined || uiVersion === undefined) continue;

			if (pluginVersion !== uiVersion) mismatches.push(`${name}: plugin.json ${pluginVersion}, ui.json ${uiVersion}`);
		}

		expect(mismatches).toEqual([]);
	});

	test("package.json and plugin.json of every plugin declare the same version", async () => {
		const mismatches: string[] = [];

		for (const name of await readdir(PLUGINS_ROOT)) {
			const pluginVersion = await declaredVersion(join(PLUGINS_ROOT, name, "plugin.json"));
			const packageVersion = await declaredVersion(join(PLUGINS_ROOT, name, "package.json"));
			if (pluginVersion === undefined || packageVersion === undefined) continue;

			if (pluginVersion !== packageVersion) mismatches.push(`${name}: plugin.json ${pluginVersion}, package.json ${packageVersion}`);
		}

		expect(mismatches).toEqual([]);
	});

	test("the changelog heading of every plugin matches its manifest version", async () => {
		const mismatches: string[] = [];

		for (const name of await readdir(PLUGINS_ROOT)) {
			const pluginVersion = await declaredVersion(join(PLUGINS_ROOT, name, "plugin.json"));
			if (pluginVersion === undefined) continue;

			const headingVersion = await changelogVersion(join(PLUGINS_ROOT, name, "changelog.md"));
			if (headingVersion !== pluginVersion) {
				mismatches.push(`${name}: plugin.json ${pluginVersion}, changelog ${headingVersion ?? "missing"}`);
			}
		}

		expect(mismatches).toEqual([]);
	});

	test("the changelog heading parser accepts pre-release and build suffixes like the checker", async () => {
		const dir = mkdtempSync(join(tmpdir(), "changelog-version-"));
		try {
			for (const [heading, version] of [
				["# v1.0.0-rc.1", "1.0.0-rc.1"],
				["# v1.0.0+build.5", "1.0.0+build.5"],
			] as const) {
				const path = join(dir, "changelog.md");
				writeFileSync(path, `${heading}\n\n- Change.\n`);

				expect(await changelogVersion(path)).toBe(version);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
