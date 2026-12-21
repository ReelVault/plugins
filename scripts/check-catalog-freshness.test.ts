import { describe, expect, test } from "bun:test";

import { formatWarning, freshnessGateFailed, staleCatalogEntries } from "./check-catalog-freshness";

describe("check-catalog-freshness", () => {
	const plugins = [
		{ id: "org.reelvault.fresh", version: "1.0.0" },
		{ id: "org.reelvault.stale", version: "1.0.4" },
		{ id: "org.reelvault.missing", version: "1.0.0" },
	];
	const catalog = new Map([
		["org.reelvault.fresh", "1.0.0"],
		["org.reelvault.stale", "1.0.3"],
	]);

	test("reports only plugins whose manifest differs from the committed catalog", () => {
		expect(staleCatalogEntries(plugins, catalog)).toEqual([
			{ id: "org.reelvault.stale", pluginVersion: "1.0.4", catalogVersion: "1.0.3" },
			{ id: "org.reelvault.missing", pluginVersion: "1.0.0", catalogVersion: undefined },
		]);
	});

	test("formats mismatched and missing entries", () => {
		expect(formatWarning({ id: "org.reelvault.stale", pluginVersion: "1.0.4", catalogVersion: "1.0.3" })).toBe(
			"org.reelvault.stale: plugin.json 1.0.4, catalog 1.0.3 (rebuild the catalog on release)",
		);
		expect(formatWarning({ id: "org.reelvault.missing", pluginVersion: "1.0.0", catalogVersion: undefined })).toBe(
			"org.reelvault.missing: plugin.json 1.0.0, missing from dist/reelvault-catalog.json (rebuild the catalog on release)",
		);
	});

	test("is quiet when every plugin matches", () => {
		expect(staleCatalogEntries([{ id: "a", version: "2.0.0" }], new Map([["a", "2.0.0"]]))).toEqual([]);
	});

	test("fails the release gate only in strict mode with stale entries", () => {
		const stale = staleCatalogEntries(plugins, catalog);
		expect(freshnessGateFailed(stale, true)).toBe(true);
		expect(freshnessGateFailed(stale, false)).toBe(false);
		expect(freshnessGateFailed([], true)).toBe(false);
	});
});
