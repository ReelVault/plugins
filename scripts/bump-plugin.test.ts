import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { applyBump, formatPlan, parseArgs, planBump, planChangelogChange, rewriteVersionField } from "./bump-plugin";

let dir: string;

const NO_SECTION_PATTERN = /has no '# v1\.1\.0' section/;
const EMPTY_UNRELEASED_PATTERN = /Unreleased.*section is empty/;
const NO_CHANGELOG_PATTERN = /no changelog\.md/;
const NOT_SEMVER_PATTERN = /not a semantic version/;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "bump-plugin-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function write(file: string, content: string): void {
	const path = join(dir, file);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

function read(file: string): Promise<string> {
	return Bun.file(join(dir, file)).text();
}

const PLUGIN_JSON = `{
	"id": "org.reelvault.demo",
	"name": "Demo",
	"version": "1.0.0",
	"entry": "./index.ts",
	"capabilities": ["storage"],
	"contributes": {
		"services": [{ "id": "demo.service", "version": "9.9.9" }]
	}
}
`;

const PACKAGE_JSON = `{
	"name": "org.reelvault.demo",
	"version": "1.0.0",
	"type": "module",
	"devDependencies": {
		"@reelvault/sdk": "1.4.0"
	}
}
`;

const UI_JSON = `{
	"name": "Demo",
	"version": "1.0.0",
	"entry": "./dist/ui/index.js"
}
`;

const UI_PACKAGE_JSON = `{
	"name": "org.reelvault.demo-ui",
	"private": true,
	"version": "1.0.0",
	"type": "module"
}
`;

const CHANGELOG = `# Unreleased

### Features

- Something new.

# v1.0.0

### Features

- First release.
`;

function setup(): void {
	write("plugin.json", PLUGIN_JSON);
	write("package.json", PACKAGE_JSON);
	write("ui.json", UI_JSON);
	write("ui/package.json", UI_PACKAGE_JSON);
	write("changelog.md", CHANGELOG);
}

describe("bump-plugin", () => {
	test("plans every mirrored version and the Unreleased promotion without writing", async () => {
		setup();

		const plan = await planBump(dir, "1.1.0");

		expect(plan.writes.map((item) => [item.file, item.from, item.to])).toEqual([
			["plugin.json", "1.0.0", "1.1.0"],
			["package.json", "1.0.0", "1.1.0"],
			["ui.json", "1.0.0", "1.1.0"],
			["ui/package.json", "1.0.0", "1.1.0"],
		]);
		expect(plan.changelog).toEqual({ kind: "rename", from: "# Unreleased", to: "# v1.1.0", text: expect.any(String) });
		// Dry run: nothing on disk moved.
		expect(await read("plugin.json")).toBe(PLUGIN_JSON);
		expect(await read("changelog.md")).toBe(CHANGELOG);
	});

	test("applies the plan and keeps nested version fields and inline formatting", async () => {
		setup();
		const plan = await planBump(dir, "1.1.0");

		await applyBump(plan);

		const manifest = JSON.parse(await read("plugin.json")) as Record<string, unknown>;
		expect(manifest.version).toBe("1.1.0");
		// A service contract version is not the plugin version.
		expect(manifest.contributes).toEqual({ services: [{ id: "demo.service", version: "9.9.9" }] });
		expect(await read("plugin.json")).toContain('"capabilities": ["storage"]');
		expect(JSON.parse(await read("package.json")).version).toBe("1.1.0");
		expect(JSON.parse(await read("ui.json")).version).toBe("1.1.0");
		expect(JSON.parse(await read("ui/package.json")).version).toBe("1.1.0");
		expect((await read("changelog.md")).startsWith("# v1.1.0\n")).toBe(true);
	});

	test("leaves a changelog that already has the new version's heading alone", async () => {
		setup();
		const changelog = "# v1.1.0\n\n- New.\n\n# v1.0.0\n\n- Old.\n";
		write("changelog.md", changelog);

		const plan = await planBump(dir, "1.1.0");

		expect(plan.changelog).toEqual({ kind: "already", heading: "# v1.1.0" });
		expect(await read("changelog.md")).toBe(changelog);
	});

	test("does not rename Unreleased when the new version heading already exists below it", () => {
		const changelog = "# Unreleased\n\n- Pending.\n\n# v1.1.0\n\n- New.\n";

		expect(planChangelogChange(changelog, "1.1.0")).toEqual({ kind: "already", heading: "# v1.1.0" });
	});

	test("refuses when the changelog has neither the new version nor Unreleased", () => {
		expect(() => planChangelogChange("# v1.0.0\n\n- Old.\n", "1.1.0")).toThrow(NO_SECTION_PATTERN);
	});

	test("refuses to promote an empty Unreleased section", () => {
		expect(() => planChangelogChange("# Unreleased\n\n# v1.0.0\n", "1.1.0")).toThrow(EMPTY_UNRELEASED_PATTERN);
	});

	test("refuses a plugin without a changelog instead of inventing one", async () => {
		setup();
		rmSync(join(dir, "changelog.md"));

		await expect(planBump(dir, "1.1.0")).rejects.toThrow(NO_CHANGELOG_PATTERN);
	});

	test("refuses an invalid version", async () => {
		setup();

		await expect(planBump(dir, "banana")).rejects.toThrow(NOT_SEMVER_PATTERN);
	});

	test("accepts a plugin without ui files", async () => {
		write("plugin.json", PLUGIN_JSON);
		write("package.json", PACKAGE_JSON);
		write("changelog.md", "# v1.1.0\n\n- New.\n");

		const plan = await planBump(dir, "1.1.0");

		expect(plan.writes.map((item) => item.file)).toEqual(["plugin.json", "package.json"]);
	});

	test("rewrites the shallowest version field and reports the current one", () => {
		const text = `{\n\t"nested": { "version": "0.0.1" },\n\t"version": "1.0.0"\n}\n`;

		expect(rewriteVersionField(text, "demo.json", "2.0.0")).toEqual({
			from: "1.0.0",
			text: `{\n\t"nested": { "version": "0.0.1" },\n\t"version": "2.0.0"\n}\n`,
		});
	});

	test("formats a no-op plan", async () => {
		write("plugin.json", PLUGIN_JSON.replace('"1.0.0"', '"1.1.0"'));
		write("package.json", PACKAGE_JSON.replace('"1.0.0"', '"1.1.0"'));
		write("changelog.md", "# v1.1.0\n\n- New.\n");

		expect(formatPlan(await planBump(dir, "1.1.0"))).toBe("already at 1.1.0");
	});

	test("parses positional arguments and --write", () => {
		expect(parseArgs(["plugins/demo", "1.1.0", "--write"])).toEqual({
			dir: "plugins/demo",
			version: "1.1.0",
			write: true,
			help: false,
			error: undefined,
		});
		expect(parseArgs(["plugins/demo", "1.1.0", "--nope"]).error).toBe("unknown argument '--nope'");
		expect(parseArgs(["a", "b", "c"]).error).toBe("unexpected argument 'c'");
	});
});
