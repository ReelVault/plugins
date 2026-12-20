import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const WORKFLOWS_DIR = join(import.meta.dir, "..", ".github", "workflows");
const USES_LINE = /^\s*(?:-\s*)?uses:\s*([^\s#]+)/;
const WORKFLOW_FILE = /\.ya?ml$/;
const SHA_PIN = /@[0-9a-f]{40}$/;

describe("workflow action pinning", () => {
	test("every remote action is pinned to a full commit SHA", () => {
		const files = readdirSync(WORKFLOWS_DIR).filter((file) => WORKFLOW_FILE.test(file));
		expect(files.length).toBeGreaterThan(0);

		let checked = 0;
		for (const file of files) {
			const lines = readFileSync(join(WORKFLOWS_DIR, file), "utf8").split("\n");
			for (const [index, line] of lines.entries()) {
				const match = line.match(USES_LINE);
				const target = match?.[1];
				if (!target || target.startsWith("./")) continue;
				checked++;
				expect(target, `${file}:${index + 1} must pin a 40-character commit SHA`).toMatch(SHA_PIN);
			}
		}

		expect(checked).toBeGreaterThan(0);
	});
});
