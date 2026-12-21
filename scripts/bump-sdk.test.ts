import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { formatPlan, isSdkVersionSpec, planSdkBump, rewriteSdkPin } from "./bump-sdk";

let dir: string;

const NOT_A_VERSION_PATTERN = /not a version or range/;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "bump-sdk-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function write(file: string, content: string): void {
	const path = join(dir, file);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

const PACKAGE_JSON = `{
	"name": "org.reelvault.demo",
	"version": "1.0.0",
	"devDependencies": {
		"@reelvault/sdk": "1.4.0",
		"typescript": "^7.0.2"
	}
}
`;

describe("bump-sdk", () => {
	test("rewrites only the SDK pin and keeps the rest of the file intact", () => {
		const rewrite = rewriteSdkPin(PACKAGE_JSON, "1.7.0");

		expect(rewrite?.from).toEqual(["1.4.0"]);
		expect(rewrite?.text).toBe(PACKAGE_JSON.replace('"@reelvault/sdk": "1.4.0"', '"@reelvault/sdk": "1.7.0"'));
	});

	test("rewrites every occurrence, including a mirrored dependencies entry", () => {
		const text = `{\n\t"dependencies": { "@reelvault/sdk": "^1.6.1" },\n\t"peerDependencies": { "@reelvault/sdk": "^1.6.1" }\n}\n`;

		const rewrite = rewriteSdkPin(text, "^1.7.0");

		expect(rewrite?.from).toEqual(["^1.6.1", "^1.6.1"]);
		expect(rewrite?.text).not.toContain("1.6.1");
		expect(rewrite?.text.match(/"\^1\.7\.0"/g)?.length).toBe(2);
	});

	test("returns undefined for a manifest without the SDK pin", () => {
		expect(rewriteSdkPin(`{ "devDependencies": { "typescript": "^7.0.2" } }`, "1.7.0")).toBeUndefined();
	});

	test("plans plugin manifests and mirrored UI manifests without writing them", async () => {
		write("plugins/demo/package.json", PACKAGE_JSON);
		write("plugins/demo/ui/package.json", PACKAGE_JSON);
		write("plugins/other/package.json", `{ "name": "other", "devDependencies": { "typescript": "^7.0.2" } }`);
		write("plugins/README.md", "not a plugin directory");

		const plan = await planSdkBump(dir, "1.7.0");

		expect(plan.changes.map((change) => change.label)).toEqual(["plugins/demo/package.json", "plugins/demo/ui/package.json"]);
		expect(plan.changes.map((change) => change.dir)).toEqual([join(dir, "plugins/demo"), join(dir, "plugins/demo/ui")]);
		expect(plan.changes.every((change) => change.from.length === 1 && change.from[0] === "1.4.0")).toBe(true);
		expect(formatPlan(plan)).toContain("plugins/demo/package.json  @reelvault/sdk 1.4.0 -> 1.7.0");
		// Planning is read-only.
		expect(await Bun.file(join(dir, "plugins/demo/package.json")).text()).toBe(PACKAGE_JSON);
	});

	test("reports an empty plan", async () => {
		write("plugins/demo/package.json", `{ "name": "demo" }`);

		expect(formatPlan(await planSdkBump(dir, "1.7.0"))).toBe("no @reelvault/sdk pin found");
	});

	test("accepts versions and ranges but refuses prose", () => {
		for (const value of ["1.7.0", "^1.7.0", "~1.7.0", "1.7.0-rc.1"]) expect(isSdkVersionSpec(value), value).toBe(true);
		for (const value of ["", "latest", "1.7", "workspace:*"]) expect(isSdkVersionSpec(value), value).toBe(false);
	});

	test("refuses an invalid version", async () => {
		await expect(planSdkBump(dir, "latest")).rejects.toThrow(NOT_A_VERSION_PATTERN);
	});
});
