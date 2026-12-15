/**
 * The `entry` written into a packaged plugin.json. `bun build <entry>
 * --outdir <staging>` emits the bundle at the staging root under the entry's
 * basename, so a nested source entry (`./src/index.ts`) still packages as
 * `./index.js` — never `././src/index.js`, which would not exist in the zip.
 */
const TYPESCRIPT_EXTENSION_PATTERN = /\.(ts|tsx)$/;

export function bundledEntryPath(entry: string): string {
	const base = entry.split("/").at(-1) ?? entry;
	return `./${base.replace(TYPESCRIPT_EXTENSION_PATTERN, ".js")}`;
}
