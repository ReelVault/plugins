#!/usr/bin/env bun
/**
 * Packages every plugin in plugins/ into a zip and generates the catalog
 * manifest (dist/reelvault-catalog.json) consumed by ReelVault servers.
 *
 * For each plugin:
 *   1. bundle index.ts with Bun (@reelvault/sdk/* stays external — the host
 *      provides the SDK itself),
 *   2. build the ui/ bundle and compile ui/schema*.ts to JSON,
 *   3. patch plugin.json to point at the bundled entry,
 *   4. zip it, hash it, append a catalog entry.
 *
 * A version that is already packaged in dist/ is reused as-is, never rebuilt:
 * installed clients verify its checksum. Changed sources ship with a version bump.
 */
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { isAbsolute, join, relative as relativePath, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { zipSync } from "fflate";
import { bundledEntryPath } from "./bundled-entry";
import {
	type ArchivedVersion,
	archivedMinServerVersion,
	buildVersionHistory,
	type CatalogVersionEntry,
	extractArchivedVersion,
	resolveEntryDate,
} from "./catalog-history";
import { changelogVersionProblem } from "./lib/check-plugin/changelog";
import { isArray, isPluginSubPath, nonEmptyString } from "./lib/check-plugin/common";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PLUGINS_DIR = join(ROOT, "plugins");
const DIST_DIR = join(ROOT, "dist");
const DIST_PLUGINS_DIR = join(DIST_DIR, "plugins");
const CATALOG_FILE_NAME = "reelvault-catalog.json";
const BASE_URL = (process.env.CATALOG_BASE_URL ?? "https://raw.githubusercontent.com/ReelVault/plugins/main/dist").replace(/\/$/, "");
const SCHEMA_FILE_PATTERN = /^schema(-[a-z0-9]+)?\.ts$/;
const TYPESCRIPT_EXTENSION_PATTERN = /\.ts$/;
/**
 * Fixed zip timestamp. Local time on purpose: zip stores local date fields, so
 * this reads back the same in every timezone.
 */
const REPRODUCIBLE_MTIME = new Date(2020, 0, 1);

interface CatalogSidecar {
	category?: string;
	homepage?: string;
	changelog?: string;
	iconUrl?: string;
	/** Oldest server release allowed to install this plugin — copied verbatim into the catalog entry. */
	minServerVersion?: string;
}

interface PluginManifest {
	id: string;
	name: string;
	version: string;
	description?: string;
	entry: string;
	capabilities?: string[];
}

interface CatalogEntry {
	id: string;
	name: string;
	version: string;
	description?: string;
	category: string;
	homepage?: string;
	iconUrl?: string;
	changelog?: string;
	/** Oldest server release allowed to install this version — carried into version history on rebuilds. */
	minServerVersion?: string;
	downloadUrl: string;
	checksum: string;
	date?: string;
	capabilities?: string[];
	versions?: CatalogVersionEntry[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
	const value = record[key];
	return typeof value === "string" ? value : undefined;
}

function stringArray(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	return value.filter((item): item is string => typeof item === "string");
}

function parsePluginManifest(raw: string): { manifest: PluginManifest; source: Record<string, unknown> } {
	const value: unknown = JSON.parse(raw);
	if (!isRecord(value)) throw new Error("plugin.json must contain a JSON object");

	const { id, name, version, entry } = value;
	if (typeof id !== "string" || typeof name !== "string" || typeof version !== "string" || typeof entry !== "string") {
		throw new Error("plugin.json is missing required string fields (id, name, version, entry)");
	}

	const manifest: PluginManifest = { id, name, version, entry };
	const description = optionalString(value, "description");
	if (description !== undefined) manifest.description = description;

	const capabilities = stringArray(value.capabilities);
	if (capabilities !== undefined) manifest.capabilities = capabilities;

	// Staging writes `source` back with only `entry` patched, so optional fields
	// the server validates (csp, minServerVersion, homepage, ...) survive the
	// build — a field whitelist here silently dropped every future addition.
	return { manifest, source: value };
}

function parseCatalogSidecar(raw: string): CatalogSidecar {
	const value: unknown = JSON.parse(raw);
	if (!isRecord(value)) return {};

	const sidecar: CatalogSidecar = {};
	const category = optionalString(value, "category");
	if (category !== undefined) sidecar.category = category;
	const homepage = optionalString(value, "homepage");
	if (homepage !== undefined) sidecar.homepage = homepage;
	const changelog = optionalString(value, "changelog");
	if (changelog !== undefined) sidecar.changelog = changelog;
	const iconUrl = optionalString(value, "iconUrl");
	if (iconUrl !== undefined) sidecar.iconUrl = iconUrl;
	const minServerVersion = optionalString(value, "minServerVersion");
	if (minServerVersion !== undefined) sidecar.minServerVersion = minServerVersion;
	return sidecar;
}

async function readCatalogSidecar(path: string): Promise<CatalogSidecar> {
	try {
		return parseCatalogSidecar(await readFile(path, "utf8"));
	} catch {
		return {};
	}
}

function isCatalogEntry(value: unknown): value is CatalogEntry {
	return isRecord(value) && typeof value.id === "string" && typeof value.version === "string" && typeof value.checksum === "string";
}

/**
 * Reads the previously published catalog so its entries can seed the version
 * history. Must run before the manifest is overwritten at the end of the build.
 */
async function readPreviousEntries(): Promise<CatalogEntry[]> {
	try {
		const parsed: unknown = JSON.parse(await readFile(join(DIST_DIR, CATALOG_FILE_NAME), "utf8"));
		if (!(isRecord(parsed) && Array.isArray(parsed.plugins))) return [];

		return parsed.plugins.filter(isCatalogEntry);
	} catch {
		return [];
	}
}

/** Checksums and manifest floors of previously published `<id>-<version>.zip` archives still sitting in dist. */
async function archivedVersions(pluginId: string): Promise<Map<string, ArchivedVersion>> {
	const versions = new Map<string, ArchivedVersion>();
	const pluginDistDir = join(DIST_PLUGINS_DIR, pluginId);
	let names: string[];
	try {
		names = await readdir(pluginDistDir);
	} catch {
		return versions;
	}

	for (const name of names) {
		const version = extractArchivedVersion(name, pluginId);
		if (version === undefined || versions.has(version)) continue;

		const zip = await readFile(join(pluginDistDir, name));
		const archived: ArchivedVersion = { checksum: `sha256-${createHash("sha256").update(zip).digest("hex")}` };
		const minServerVersion = archivedMinServerVersion(zip, pluginId);
		if (minServerVersion !== undefined) archived.minServerVersion = minServerVersion;
		versions.set(version, archived);
	}

	return versions;
}

async function* walk(directory: string): AsyncGenerator<[string, Uint8Array]> {
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) {
			yield* walk(path);
		} else if (entry.isFile()) {
			yield [path, new Uint8Array(await readFile(path))];
		}
	}
}

async function bundle(source: string, outdir: string): Promise<void> {
	const proc = Bun.spawn(["bun", "build", source, "--outdir", outdir, "--target", "bun", "--external", "@reelvault/sdk"], {
		cwd: ROOT,
		stdout: "inherit",
		stderr: "inherit",
	});
	const code = await proc.exited;
	if (code !== 0) throw new Error(`bun build failed for ${source} (exit ${code})`);
}

/**
 * Builds a plugin's frontend bundle. The author ships `ui/` with its own
 * package.json; `bun run build` must emit `ui/dist`. Plugins without a `ui/`
 * directory may instead commit a prebuilt `dist/ui` — both are copied into the
 * package under `dist/ui`.
 */
async function buildPluginUi(sourceDir: string): Promise<void> {
	const uiDir = join(sourceDir, "ui");
	if (!(await Bun.file(join(uiDir, "package.json")).exists())) return;

	const install = Bun.spawn(["bun", "install"], {
		cwd: uiDir,
		stdout: "inherit",
		stderr: "inherit",
	});
	if ((await install.exited) !== 0) throw new Error(`bun install failed for UI in ${uiDir}`);

	// Schema-only plugins have no custom-element entry to bundle.
	if (!(await Bun.file(join(uiDir, "src", "index.tsx")).exists())) return;

	const build = Bun.spawn(["bun", "run", "build"], {
		cwd: uiDir,
		stdout: "inherit",
		stderr: "inherit",
	});
	if ((await build.exited) !== 0) throw new Error(`UI build failed for ${uiDir}`);
}

/** True when `target` resolves inside `root` (lexically; both inputs are already absolute). */
function isPathInside(root: string, target: string): boolean {
	const rel = relativePath(root, target);

	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Packs the event files `ui.json` lists and the images they name, at the same
 * relative paths. Every plugin-supplied path is validated as a subpath and
 * resolved+confined to both the source and staging directories, so a traversal
 * entry cannot read or write outside the plugin package.
 */
async function stageSeasonalEvents(sourceDir: string, stagingDir: string): Promise<void> {
	const sourceRoot = resolve(sourceDir);
	const stagingRoot = resolve(stagingDir);
	const confined = (path: string): { sourcePath: string; stagingPath: string } => {
		if (!isPluginSubPath(path) || path.startsWith("/")) throw new Error(`Seasonal event path must be a plugin-relative subpath: ${path}`);
		const sourcePath = resolve(sourceRoot, path);
		const stagingPath = resolve(stagingRoot, path);
		if (!(isPathInside(sourceRoot, sourcePath) && isPathInside(stagingRoot, stagingPath)))
			throw new Error(`Seasonal event path escapes the plugin directory: ${path}`);

		return { sourcePath, stagingPath };
	};
	const stage = async (path: string): Promise<void> => {
		const { sourcePath, stagingPath } = confined(path);
		await Bun.write(stagingPath, await Bun.file(sourcePath).arrayBuffer());
	};
	const ui: unknown = await Bun.file(join(sourceDir, "ui.json")).json();
	const eventFiles = isRecord(ui) && isArray(ui.seasonalEventFiles) ? ui.seasonalEventFiles.filter(nonEmptyString) : [];
	for (const eventFile of eventFiles) {
		const event: unknown = await Bun.file(confined(eventFile).sourcePath).json();
		const decorations = isRecord(event) && isArray(event.decorations) ? event.decorations : [];
		await stage(eventFile);
		for (const decoration of decorations) {
			if (isRecord(decoration) && nonEmptyString(decoration.asset)) await stage(decoration.asset);
		}
	}
}

/**
 * Compiles every type-safe schema module (`ui/schema.ts`, `ui/schema-*.ts`) to
 * `ui/dist/<name>.json`, which the plugin's `ui.json` references via `schemaRef`.
 * Each module default-exports a schema produced by `@reelvault/sdk/ui` builders.
 */
async function buildPluginSchema(sourceDir: string): Promise<void> {
	const uiDir = join(sourceDir, "ui");
	if (!(await isDirectory(uiDir))) return;

	const schemaFiles = (await readdir(uiDir, { withFileTypes: true })).filter(
		(entry) => entry.isFile() && SCHEMA_FILE_PATTERN.test(entry.name),
	);
	if (schemaFiles.length === 0) return;

	const outDir = join(uiDir, "dist");
	await mkdir(outDir, { recursive: true });
	for (const file of schemaFiles) {
		const source = join(uiDir, file.name);
		const module: unknown = await import(`${source}?build=${Date.now()}`);
		const schema = module && typeof module === "object" && "default" in module ? module.default : undefined;
		if (!schema || typeof schema !== "object") throw new Error(`ui/${file.name} must default-export a schema object`);

		const outName = file.name.replace(TYPESCRIPT_EXTENSION_PATTERN, ".json");
		await Bun.write(join(outDir, outName), `${JSON.stringify(schema, null, "\t")}\n`);
	}
}

async function isDirectory(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isDirectory();
	} catch {
		return false;
	}
}

async function resolveUiDist(sourceDir: string): Promise<string | null> {
	const candidates = [join(sourceDir, "ui", "dist"), join(sourceDir, "dist", "ui")];
	for (const candidate of candidates) {
		if (await isDirectory(candidate)) return candidate;
	}
	return null;
}

async function stageUiAssets(sourceDist: string, stagingDir: string): Promise<void> {
	const target = join(stagingDir, "dist", "ui");
	await mkdir(target, { recursive: true });
	for await (const [path, bytes] of walk(sourceDist)) {
		const relative = path.slice(sourceDist.length + 1).replaceAll("\\", "/");
		await Bun.write(join(target, relative), bytes);
	}
}

const catalogEntries: CatalogEntry[] = [];
const previousEntries = await readPreviousEntries();

for (const pluginDirName of (await readdir(PLUGINS_DIR, { withFileTypes: true }))
	.filter((entry) => entry.isDirectory())
	.map((entry) => entry.name)) {
	const sourceDir = join(PLUGINS_DIR, pluginDirName);
	const { manifest, source } = parsePluginManifest(await readFile(join(sourceDir, "plugin.json"), "utf8"));
	const sidecar = await readCatalogSidecar(join(sourceDir, "catalog.json"));
	const changelog = optionalString(source, "changelog") ?? sidecar.changelog;
	const minServerVersion = optionalString(source, "minServerVersion") ?? sidecar.minServerVersion;
	// plugin.json owns the released version; a stale changelog heading must not ship.
	// A leading `# Unreleased` section is allowed; its pending notes stay in the file.
	const changelogProblem = changelogVersionProblem(await Bun.file(join(sourceDir, "changelog.md")).text(), manifest.version);
	if (changelogProblem !== undefined) throw new Error(`${manifest.id}: ${changelogProblem.message}`);
	const previous = previousEntries.find((candidate) => candidate.id === manifest.id);

	const zipName = `${manifest.id}-${manifest.version}.zip`;
	const zipPath = join(DIST_PLUGINS_DIR, manifest.id, zipName);
	const entryBase = {
		id: manifest.id,
		name: manifest.name,
		version: manifest.version,
		...(manifest.description ? { description: manifest.description } : {}),
		category: sidecar.category ?? "other",
		...(sidecar.homepage ? { homepage: sidecar.homepage } : {}),
		...(sidecar.iconUrl ? { iconUrl: sidecar.iconUrl } : {}),
		...(changelog ? { changelog } : {}),
		...(minServerVersion ? { minServerVersion } : {}),
		...(manifest.capabilities ? { capabilities: manifest.capabilities } : {}),
	};

	// A packaged version is never rebuilt: its checksum is what clients verify, and
	// a rebuild would change it. Source changes need a version bump to be released.
	if (await Bun.file(zipPath).exists()) {
		const zip = await readFile(zipPath);
		catalogEntries.push({
			...entryBase,
			downloadUrl: `${BASE_URL}/plugins/${manifest.id}/${zipName}`,
			checksum: `sha256-${createHash("sha256").update(zip).digest("hex")}`,
			date: resolveEntryDate(previous, manifest.version),
		});
		console.log(`kept ${manifest.id}@${manifest.version} (already packaged; bump the version to release changes)`);
		continue;
	}

	const stagingDir = join(DIST_DIR, ".build", manifest.id);
	await rm(stagingDir, { recursive: true, force: true });
	await mkdir(stagingDir, { recursive: true });

	const entrySource = join(sourceDir, manifest.entry);
	if (await Bun.file(join(sourceDir, "package.json")).exists()) {
		const install = Bun.spawn(["bun", "install"], {
			cwd: sourceDir,
			stdout: "inherit",
			stderr: "inherit",
		});
		if ((await install.exited) !== 0) throw new Error(`bun install failed for ${manifest.id}`);
	}
	await bundle(entrySource, stagingDir);
	const bundledEntry = bundledEntryPath(manifest.entry);

	const stagedManifest = {
		...source,
		entry: bundledEntry,
	};
	await Bun.write(join(stagingDir, "plugin.json"), JSON.stringify(stagedManifest, null, "\t"));
	if (await Bun.file(join(sourceDir, "ui.json")).exists()) {
		await Bun.write(join(stagingDir, "ui.json"), await Bun.file(join(sourceDir, "ui.json")).arrayBuffer());
		await stageSeasonalEvents(sourceDir, stagingDir);
	}

	// Frontend: build the plugin's own web bundle (ui/) and pack it under dist/ui.
	// Rebuild UI output from scratch so removed bundles/schemas don't linger in the zip.
	await rm(join(sourceDir, "ui", "dist"), { recursive: true, force: true });
	await buildPluginUi(sourceDir);
	await buildPluginSchema(sourceDir);
	const uiDist = await resolveUiDist(sourceDir);
	if (uiDist) await stageUiAssets(uiDist, stagingDir);

	const entries: Array<[string, Uint8Array]> = [];
	for await (const [path, bytes] of walk(stagingDir)) {
		entries.push([`${manifest.id}/${path.slice(stagingDir.length + 1).replaceAll("\\", "/")}`, bytes]);
	}
	// The same sources must always give the same bytes. fflate stamps every entry
	// with the current time by default, and directory order differs per filesystem,
	// so without this each rebuild changed the checksum. Paths are unique, so the
	// comparison never returns 0; code-unit order keeps it locale-independent.
	entries.sort((left, right) => (left[0] < right[0] ? -1 : 1));
	const zip = zipSync(Object.fromEntries(entries), { mtime: REPRODUCIBLE_MTIME });
	const checksum = `sha256-${createHash("sha256").update(zip).digest("hex")}`;
	await mkdir(join(DIST_PLUGINS_DIR, manifest.id), { recursive: true });
	await Bun.write(zipPath, zip);

	catalogEntries.push({
		...entryBase,
		downloadUrl: `${BASE_URL}/plugins/${manifest.id}/${zipName}`,
		checksum,
		date: resolveEntryDate(previous, manifest.version),
	});

	console.log(`packaged ${manifest.id}@${manifest.version} → ${zipName} (${zip.byteLength} bytes)`);
}

await rm(join(DIST_DIR, ".build"), { recursive: true, force: true });

const previousById = new Map(previousEntries.map((entry) => [entry.id, entry] as const));
for (const entry of catalogEntries) {
	const versions = buildVersionHistory(entry.id, entry.version, previousById.get(entry.id), await archivedVersions(entry.id), BASE_URL);
	if (versions.length > 0) entry.versions = versions;
}

catalogEntries.sort((left, right) => left.id.localeCompare(right.id));
const manifest = {
	apiVersion: 1,
	name: "ReelVault Official",
	plugins: catalogEntries,
};
await Bun.write(join(DIST_DIR, CATALOG_FILE_NAME), `${JSON.stringify(manifest, null, "\t")}\n`);
console.log(`wrote ${CATALOG_FILE_NAME} with ${catalogEntries.length} plugins`);
