import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { config } from "./config";

interface EventFile {
	id: string;
	decorations: Array<{ asset: string; setting?: string }>;
}

const here = (path: string): string => join(import.meta.dir, path);

describe("seasonal event files", () => {
	test("every image an event names is shipped with the plugin", async () => {
		const ui: { seasonalEventFiles: string[] } = await Bun.file(here("ui.json")).json();
		const events: EventFile[] = await Promise.all(ui.seasonalEventFiles.map((file) => Bun.file(here(file)).json()));
		const assets = events.flatMap((event) => event.decorations.map((decoration) => decoration.asset));

		const present = await Promise.all(assets.map((asset) => Bun.file(here(asset)).exists()));

		expect(assets.filter((_, index) => !present[index])).toEqual([]);
	});

	test("every decoration setting names a boolean config field", async () => {
		const ui: { seasonalEventFiles: string[] } = await Bun.file(here("ui.json")).json();
		const events: EventFile[] = await Promise.all(ui.seasonalEventFiles.map((file) => Bun.file(here(file)).json()));
		const settings = events.flatMap((event) =>
			event.decorations.flatMap((decoration) => (decoration.setting === undefined ? [] : [decoration.setting])),
		);
		const booleans = new Set(config.descriptors.filter((descriptor) => descriptor.type === "boolean").map((descriptor) => descriptor.name));

		expect(settings.filter((setting) => !booleans.has(setting))).toEqual([]);
	});

	test("every event can be chosen under the override setting", async () => {
		const ui: { seasonalEventFiles: string[]; seasonalEventOverrideField: string } = await Bun.file(here("ui.json")).json();
		const events: EventFile[] = await Promise.all(ui.seasonalEventFiles.map((file) => Bun.file(here(file)).json()));
		const field = config.descriptors.find((descriptor) => descriptor.name === ui.seasonalEventOverrideField);
		const choices = new Set(field?.options?.map((option) => String(option.value)));

		expect(field?.type).toBe("select");
		expect(events.map((event) => event.id).filter((id) => !choices.has(id))).toEqual([]);
	});
});
