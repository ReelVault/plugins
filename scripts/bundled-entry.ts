/**
 * The `entry` written into a packaged plugin.json. `bun build <entry>
 * --outdir <staging>` emits the bundle at the staging root under the entry's
 * basename, so a nested source entry (`./src/index.ts`) still packages as
 * `./index.js` — never `././src/index.js`, which would not exist in the zip.
 */
const TYPESCRIPT_EXTENSION_PATTERN = /\.(ts|tsx)$/;
/** A manifest written on Windows may use backslash separators (`./src\index.ts`). */
const PATH_SEPARATOR_PATTERN = /[\\/]/;

export function bundledEntryPath(entry: string): string {
	const base = entry.split(PATH_SEPARATOR_PATTERN).at(-1) ?? entry;
	return `./${base.replace(TYPESCRIPT_EXTENSION_PATTERN, ".js")}`;
}
