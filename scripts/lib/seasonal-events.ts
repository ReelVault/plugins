import { mkdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative as relativePath, resolve, sep } from "node:path";

import { isArray, isConfinedRelativeEntry, isRecord, nonEmptyString } from "./check-plugin/common";

/** True when `target` resolves inside `root` (both inputs are absolute). */
function isPathInside(root: string, target: string): boolean {
	const rel = relativePath(root, target);

	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Packs the event files `ui.json` lists and the images they name, at the same
 * relative paths. Every plugin-supplied path is validated as a `./` relative
 * subpath, resolved and confined lexically to both the source and staging
 * directories, and the source file's real path must stay inside the plugin
 * directory so a symlink cannot pull in host files.
 */
export async function stageSeasonalEvents(sourceDir: string, stagingDir: string): Promise<void> {
	const sourceRoot = resolve(sourceDir);
	const sourceRootReal = await realpath(sourceRoot);
	const stagingRoot = resolve(stagingDir);
	await mkdir(stagingRoot, { recursive: true });
	const stagingRootReal = await realpath(stagingRoot);

	const resolveConfined = async (path: string): Promise<{ sourcePath: string; stagingPath: string }> => {
		if (!isConfinedRelativeEntry(path))
			throw new Error(`Seasonal event path must be a plugin-relative subpath starting with './': ${path}`);
		const lexicalSource = resolve(sourceRoot, path);
		const stagingPath = resolve(stagingRoot, path);
		if (!(isPathInside(sourceRoot, lexicalSource) && isPathInside(stagingRoot, stagingPath)))
			throw new Error(`Seasonal event path escapes the plugin directory: ${path}`);
		const sourcePath = await realpath(lexicalSource);
		if (!isPathInside(sourceRootReal, sourcePath)) throw new Error(`Seasonal event path escapes the plugin directory: ${path}`);

		return { sourcePath, stagingPath };
	};

	const stage = async (path: string): Promise<void> => {
		const { sourcePath, stagingPath } = await resolveConfined(path);
		const stagingParent = dirname(stagingPath);
		await mkdir(stagingParent, { recursive: true });
		if (!isPathInside(stagingRootReal, await realpath(stagingParent)))
			throw new Error(`Seasonal event path escapes the staging directory: ${path}`);
		await Bun.write(stagingPath, await Bun.file(sourcePath).arrayBuffer());
	};

	const ui: unknown = await Bun.file(join(sourceRoot, "ui.json")).json();
	const eventFiles = isRecord(ui) && isArray(ui.seasonalEventFiles) ? ui.seasonalEventFiles.filter(nonEmptyString) : [];
	for (const eventFile of eventFiles) {
		const event: unknown = await Bun.file((await resolveConfined(eventFile)).sourcePath).json();
		const decorations = isRecord(event) && isArray(event.decorations) ? event.decorations : [];
		await stage(eventFile);
		for (const decoration of decorations) {
			if (isRecord(decoration) && nonEmptyString(decoration.asset)) await stage(decoration.asset);
		}
	}
}
