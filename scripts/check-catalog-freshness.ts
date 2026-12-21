#!/usr/bin/env bun
/**
 * Warns when a plugin's manifest version is not the version committed in
 * dist/reelvault-catalog.json.
 *
 * Usage: bun scripts/check-catalog-freshness.ts [--strict]
 *
 * Warning only (exit 0) by default; --strict exits 1 on any stale entry and is
 * used by the release-tag gate in .github/workflows/catalog-freshness.yml.
 * Rebuilding the catalog is a release action owned by build-catalog: a stale
 * entry means the next release must repackage it.
 */
import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { errorMessage, isRecord } from "./lib/check-plugin/common";

const CATALOG_FILE = join("dist", "reelvault-catalog.json");

export interface PluginVersion {
	readonly id: string;
	readonly version: string;
}

export interface StaleCatalogEntry {
	readonly id: string;
	readonly pluginVersion: string;
	/** Version in the committed catalog, or undefined when the plugin is absent from it. */
	readonly catalogVersion: string | undefined;
}

/** Plugins whose manifest version differs from the committed catalog entry, in input order. */
export function staleCatalogEntries(plugins: readonly PluginVersion[], catalog: ReadonlyMap<string, string>): StaleCatalogEntry[] {
	const stale: StaleCatalogEntry[] = [];
	for (const plugin of plugins) {
		const catalogVersion = catalog.get(plugin.id);
		if (catalogVersion !== plugin.version) stale.push({ id: plugin.id, pluginVersion: plugin.version, catalogVersion });
	}

	return stale;
}

export function formatWarning(entry: StaleCatalogEntry): string {
	return entry.catalogVersion === undefined
		? `${entry.id}: plugin.json ${entry.pluginVersion}, missing from ${CATALOG_FILE} (rebuild the catalog on release)`
		: `${entry.id}: plugin.json ${entry.pluginVersion}, catalog ${entry.catalogVersion} (rebuild the catalog on release)`;
}

/** Whether a strict freshness run must fail on these stale entries. */
export function freshnessGateFailed(stale: readonly StaleCatalogEntry[], strict: boolean): boolean {
	return strict && stale.length > 0;
}

/** Reads plugin id/version pairs from plugins/<id>/plugin.json, sorted by id. */
export async function readPluginVersions(repoRoot: string): Promise<PluginVersion[]> {
	const pluginsDir = join(repoRoot, "plugins");
	const versions: PluginVersion[] = [];
	for (const entry of (await readdir(pluginsDir, { withFileTypes: true })).toSorted((left, right) => left.name.localeCompare(right.name))) {
		if (!entry.isDirectory()) continue;
		const manifest: unknown = await Bun.file(join(pluginsDir, entry.name, "plugin.json")).json();
		if (!isRecord(manifest) || typeof manifest.id !== "string" || typeof manifest.version !== "string")
			throw new Error(`plugins/${entry.name}/plugin.json must declare string id and version`);
		versions.push({ id: manifest.id, version: manifest.version });
	}

	return versions;
}

/** Maps catalog plugin id to its current version. */
export async function readCatalogVersions(repoRoot: string): Promise<Map<string, string>> {
	const catalog: unknown = await Bun.file(join(repoRoot, CATALOG_FILE)).json();
	if (!(isRecord(catalog) && Array.isArray(catalog.plugins))) throw new Error(`${CATALOG_FILE} must contain a plugins array`);

	const versions = new Map<string, string>();
	for (const entry of catalog.plugins) {
		if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.version !== "string") continue;
		versions.set(entry.id, entry.version);
	}

	return versions;
}

if (import.meta.main) {
	try {
		const strict = process.argv.includes("--strict");
		const root = join(import.meta.dir, "..");
		const stale = staleCatalogEntries(await readPluginVersions(root), await readCatalogVersions(root));
		for (const entry of stale) console.warn(`check-catalog-freshness: ${formatWarning(entry)}`);
		console.log(`${stale.length} stale catalog entr${stale.length === 1 ? "y" : "ies"}`);
		if (freshnessGateFailed(stale, strict)) {
			console.error("check-catalog-freshness: release gate failed; rebuild the catalog before tagging");
			process.exit(1);
		}
		process.exit(0);
	} catch (error) {
		console.error(`check-catalog-freshness: ${errorMessage(error)}`);
		process.exit(1);
	}
}
