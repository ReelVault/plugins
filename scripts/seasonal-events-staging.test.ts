import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { stageSeasonalEvents } from "./lib/seasonal-events";

let root: string;
let source: string;
let staging: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "seasonal-staging-"));
	source = join(root, "source");
	staging = join(root, "staging");
	await mkdir(source, { recursive: true });
	await mkdir(staging, { recursive: true });
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

async function writeSource(file: string, content: string): Promise<void> {
	const path = join(source, file);
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, content);
}

async function writeUi(seasonalEventFiles: unknown): Promise<void> {
	await writeSource("ui.json", JSON.stringify({ name: "Demo", version: "1.0.0", seasonalEventFiles }));
}

describe("stageSeasonalEvents", () => {
	test("stages the event files and every named decoration at the same relative paths", async () => {
		await writeUi(["./events/christmas/event.json"]);
		await writeSource(
			"events/christmas/event.json",
			JSON.stringify({
				id: "christmas",
				decorations: [
					{ kind: "image", asset: "./events/christmas/hat.svg" },
					{ kind: "particles", asset: "./events/christmas/flake.svg" },
				],
			}),
		);
		await writeSource("events/christmas/hat.svg", "<svg>hat</svg>");
		await writeSource("events/christmas/flake.svg", "<svg>flake</svg>");

		await stageSeasonalEvents(source, staging);

		expect(await readFile(join(staging, "events/christmas/event.json"), "utf8")).toContain('"id":"christmas"');
		expect(await readFile(join(staging, "events/christmas/hat.svg"), "utf8")).toBe("<svg>hat</svg>");
		expect(await readFile(join(staging, "events/christmas/flake.svg"), "utf8")).toBe("<svg>flake</svg>");
	});

	test("rejects seasonal paths outside the relative ./ grammar", async () => {
		for (const file of ["events/christmas/event.json", "./events/./event.json", "./events/%2e%2e/outside.json", "/etc/passwd"]) {
			await writeSource(file.startsWith("/") ? "unused.json" : file, JSON.stringify({ id: "x", decorations: [] }));
			await writeUi([file]);

			await expect(stageSeasonalEvents(source, staging), file).rejects.toThrow("Seasonal event path must be");
		}
	});

	test("rejects an event file symlinked outside the plugin directory", async () => {
		const outside = join(root, "outside.json");
		await writeFile(outside, JSON.stringify({ id: "escaped", decorations: [] }));
		await mkdir(join(source, "events"), { recursive: true });
		await symlink(outside, join(source, "events/event.json"));
		await writeUi(["./events/event.json"]);

		await expect(stageSeasonalEvents(source, staging)).rejects.toThrow("escapes the plugin directory");
		expect(await Bun.file(join(staging, "events/event.json")).exists()).toBe(false);
	});

	test("rejects a decoration asset symlinked outside the plugin directory", async () => {
		const outside = join(root, "outside.svg");
		await writeFile(outside, "<svg>secret</svg>");
		await writeUi(["./events/christmas/event.json"]);
		await writeSource(
			"events/christmas/event.json",
			JSON.stringify({ id: "christmas", decorations: [{ kind: "image", asset: "./events/christmas/hat.svg" }] }),
		);
		await symlink(outside, join(source, "events/christmas/hat.svg"));

		await expect(stageSeasonalEvents(source, staging)).rejects.toThrow("escapes the plugin directory");
		expect(await Bun.file(join(staging, "events/christmas/hat.svg")).exists()).toBe(false);
	});
});
