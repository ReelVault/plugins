import { describe, expect, test } from "bun:test";
import { join } from "node:path";

interface EventFile {
	id: string;
	decorations: Array<{ asset: string }>;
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
});
