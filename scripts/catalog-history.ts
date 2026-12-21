/**
 * Pure version-history logic for the catalog builder: merging previously
 * published versions of a plugin into the `versions[]` catalog field that
 * powers admin-side rollbacks.
 */
import { unzipSync } from "fflate";

import { isRecord, nonEmptyString } from "./lib/check-plugin/common";

export interface CatalogVersionEntry {
	version: string;
	date?: string;
	changelog?: string;
	/** Oldest server release allowed to install this version — preserved so rollbacks keep their gate. */
	minServerVersion?: string;
	downloadUrl: string;
	checksum: string;
}

/** What a previously published archive zip still proves: its checksum, and the server floor its own manifest declared. */
export interface ArchivedVersion {
	checksum: string;
	minServerVersion?: string;
}

/** The slice of a previously published catalog entry that the history needs. */
export interface CatalogHistoryEntry {
	version: string;
	date?: string;
	changelog?: string;
	minServerVersion?: string;
	checksum: string;
	versions?: CatalogVersionEntry[];
}

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/;
const ZIP_EXTENSION = ".zip";

export function isSemverVersion(value: string): boolean {
	return VERSION_PATTERN.test(value);
}

/** The `minServerVersion` declared by an archived zip's own manifest, if it has one. */
export function archivedMinServerVersion(zip: Uint8Array, pluginId: string): string | undefined {
	try {
		const files = unzipSync(zip);
		const manifestPath = `${pluginId}/plugin.json`;
		if (!Object.hasOwn(files, manifestPath)) return undefined;

		const parsed: unknown = JSON.parse(new TextDecoder().decode(files[manifestPath]));
		if (!isRecord(parsed)) return undefined;

		return nonEmptyString(parsed.minServerVersion) ? parsed.minServerVersion : undefined;
	} catch {
		return undefined;
	}
}

/** Extracts the semver version from a published `<pluginId>-<version>.zip` name. */
export function extractArchivedVersion(zipName: string, pluginId: string): string | undefined {
	const prefix = `${pluginId}-`;
	if (!(zipName.startsWith(prefix) && zipName.endsWith(ZIP_EXTENSION))) return undefined;

	const version = zipName.slice(prefix.length, -ZIP_EXTENSION.length);
	return isSemverVersion(version) ? version : undefined;
}

/**
 * The publish date is stamped once per version and preserved on rebuilds, so
 * repackaging a plugin does not make it look freshly released.
 */
export function resolveEntryDate(previous: CatalogHistoryEntry | undefined, currentVersion: string): string {
	if (previous?.version === currentVersion && previous.date !== undefined) return previous.date;

	return new Date().toISOString();
}

/** The public download URL of an archived release inside the dist folder layout. */
export function archiveUrl(baseUrl: string, pluginId: string, version: string): string {
	return `${baseUrl}/plugins/${pluginId}/${pluginId}-${version}.zip`;
}

/**
 * Builds the `versions[]` list (newest first) for a catalog entry. Sources, in
 * priority order: the previous catalog's latest entry, its recorded history,
 * and archived dist zips — whose checksums are recomputed on the spot because
 * versions published before history tracking have no recorded digest, and
 * whose manifest `minServerVersion` is read back because earlier catalogs may
 * not have recorded it per version.
 * Download URLs are rebuilt from the current base so a repository rename does
 * not strand old versions.
 */
export function buildVersionHistory(
	pluginId: string,
	currentVersion: string,
	previous: CatalogHistoryEntry | undefined,
	archivedVersions: ReadonlyMap<string, ArchivedVersion>,
	baseUrl: string,
): CatalogVersionEntry[] {
	const history = new Map<string, CatalogVersionEntry>();
	const record = (entry: CatalogVersionEntry): void => {
		if (entry.version === currentVersion || !isSemverVersion(entry.version) || history.has(entry.version)) return;

		history.set(entry.version, entry);
	};

	if (previous) record(toVersionEntry(previous, pluginId, baseUrl));
	for (const entry of previous?.versions ?? []) record(toVersionEntry(entry, pluginId, baseUrl));

	for (const [version, archived] of archivedVersions) {
		if (version === currentVersion || !isSemverVersion(version)) continue;

		const known = history.get(version);
		const rebuilt: CatalogVersionEntry = {
			version,
			downloadUrl: archiveUrl(baseUrl, pluginId, version),
			checksum: archived.checksum,
		};
		if (known?.date !== undefined) rebuilt.date = known.date;
		if (known?.changelog !== undefined) rebuilt.changelog = known.changelog;
		// The zip's own manifest is the immutable record of its floor; a recorded
		// catalog value only fills in when the archive predates the field.
		const minServerVersion = archived.minServerVersion ?? known?.minServerVersion;
		if (minServerVersion !== undefined) rebuilt.minServerVersion = minServerVersion;
		history.set(version, rebuilt);
	}

	return [...history.values()].toSorted((left, right) => Bun.semver.order(right.version, left.version));
}

function toVersionEntry(entry: CatalogHistoryEntry, pluginId: string, baseUrl: string): CatalogVersionEntry {
	const version: CatalogVersionEntry = {
		version: entry.version,
		downloadUrl: archiveUrl(baseUrl, pluginId, entry.version),
		checksum: entry.checksum,
	};
	if (entry.date !== undefined) version.date = entry.date;
	if (entry.changelog !== undefined) version.changelog = entry.changelog;
	if (entry.minServerVersion !== undefined) version.minServerVersion = entry.minServerVersion;

	return version;
}
