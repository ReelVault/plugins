/** Shared plumbing for the standalone plugin checker: diagnostics, JSON reads and small validators. */
export type Severity = "error" | "warning";

export interface Diagnostic {
	readonly file: string;
	readonly line: number;
	readonly severity: Severity;
	readonly code: string;
	readonly message: string;
}

export type AddDiagnostic = (file: string, line: number, severity: Severity, code: string, message: string) => void;

export interface JsonDocument {
	readonly value: Record<string, unknown>;
	readonly text: string;
}

const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/;
const ALLOWED_HREF_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:"]);
const REGEX_ESCAPE_PATTERN = /[.*+?^${}()|[\]\\]/g;
const LINE_SPLIT_PATTERN = /\r?\n/;
const PATH_SEPARATOR_PATTERN = /[\\/]/;
const URL_SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:/i;

/** `Array.isArray` narrows unknown to `any[]`; this guard keeps every item typed as unknown. */
export function isArray(value: unknown): value is readonly unknown[] {
	return Array.isArray(value);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function nonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

/** A plain string or a non-empty locale map, matching the host's localized text rule. */
export function isLocalizedText(value: unknown): boolean {
	if (nonEmptyString(value)) return true;
	if (!isRecord(value)) return false;

	return Object.keys(value).length > 0 && Object.values(value).every((item) => nonEmptyString(item));
}

export function stringList(value: unknown): string[] | undefined {
	if (!isArray(value)) return undefined;

	const items: string[] = [];
	for (const item of value) {
		if (!nonEmptyString(item)) return undefined;
		items.push(item);
	}

	return items;
}

export function display(value: unknown): string {
	if (typeof value === "string") return value;
	if (value === undefined) return "undefined";
	if (value === null) return "null";

	const json: unknown = JSON.stringify(value);
	return typeof json === "string" ? json : `<${typeof value}>`;
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function createAdd(diagnostics: Diagnostic[]): AddDiagnostic {
	return (file, line, severity, code, message) => {
		diagnostics.push({ file, line, severity, code, message });
	};
}

export function sortDiagnostics(diagnostics: readonly Diagnostic[]): Diagnostic[] {
	return diagnostics.toSorted((left, right) => {
		if (left.file !== right.file) return compareText(left.file, right.file);
		if (left.line !== right.line) return left.line - right.line;
		if (left.code !== right.code) return compareText(left.code, right.code);

		return compareText(left.message, right.message);
	});
}

function compareText(left: string, right: string): -1 | 0 | 1 {
	if (left < right) return -1;
	if (left === right) return 0;

	return 1;
}

export function formatDiagnostic(diagnostic: Diagnostic): string {
	return `${diagnostic.file}:${diagnostic.line} ${diagnostic.code}: ${diagnostic.message}`;
}

/** Locates the first line declaring one of the fields in a JSON path, falling back to line 1. */
export function jsonLine(text: string, path: ReadonlyArray<string | number>): number {
	const lines = text.split(LINE_SPLIT_PATTERN);
	for (let index = path.length - 1; index >= 0; index -= 1) {
		const part = path[index];
		if (typeof part !== "string") continue;

		const pattern = new RegExp(`"${part.replaceAll(REGEX_ESCAPE_PATTERN, "\\$&")}"\\s*:`);
		const found = lines.findIndex((line) => pattern.test(line));
		if (found >= 0) return found + 1;
	}

	return 1;
}

/** Reads a JSON object, reporting a missing or malformed file at a useful line. */
export async function readJsonDocument(path: string, file: string, add: AddDiagnostic, required = true): Promise<JsonDocument | undefined> {
	const handle = Bun.file(path);
	if (!(await handle.exists())) {
		if (required) add(file, 1, "error", "FILE_MISSING", `${file} is missing`);

		return undefined;
	}

	const text = await handle.text();
	let parsed: unknown;
	try {
		parsed = JSON.parse(text) as unknown;
	} catch (error) {
		add(file, 1, "error", "JSON_INVALID", `${file} is not valid JSON: ${errorMessage(error)}`);

		return undefined;
	}

	if (!isRecord(parsed)) {
		add(file, 1, "error", "JSON_NOT_OBJECT", `${file} must contain a JSON object`);

		return undefined;
	}

	return { value: parsed, text };
}

export function isSemver(value: string): boolean {
	if (!SEMVER_PATTERN.test(value)) return false;

	try {
		Bun.semver.order(value, value);
		return true;
	} catch {
		return false;
	}
}

/** `undefined` when either version is unparseable, so callers can skip the comparison. */
export function compareSemver(left: string, right: string): number | undefined {
	try {
		return Bun.semver.order(left, right);
	} catch {
		return undefined;
	}
}

export function isRelativeEntry(value: string): boolean {
	return value.startsWith("./") && !value.split(PATH_SEPARATOR_PATTERN).includes("..");
}

/** Site-relative paths and absolute http(s) URLs only. Backslashes are rejected because browsers treat them as slashes, turning `/\evil.com` protocol-relative. */
export function isSafeHref(value: unknown): value is string {
	if (!nonEmptyString(value) || hasControlCharacters(value) || value.trim() !== value || value.startsWith("//") || value.includes("\\")) {
		return false;
	}
	if (value.startsWith("/")) return true;

	try {
		return ALLOWED_HREF_PROTOCOLS.has(new URL(value).protocol);
	} catch {
		return false;
	}
}

function hasControlCharacters(value: string): boolean {
	for (let index = 0; index < value.length; index += 1) {
		const code = value.charCodeAt(index);
		if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
	}
	return false;
}

/** Mirrors the SDK client's plugin path segment guard: one decode, no dot/separator/control smuggling. */
function isUnsafeSegment(segment: string): boolean {
	let decoded: string;
	try {
		decoded = decodeURIComponent(segment);
		// Refuses a raw unpaired surrogate that decodeURIComponent passes through.
		encodeURIComponent(segment);
	} catch {
		return true;
	}

	return decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\") || hasControlCharacters(decoded);
}

/** A plugin file path in the `./...` form, without traversal, unsafe segments, or dot segments. */
export function isConfinedRelativeEntry(value: unknown): boolean {
	return typeof value === "string" && isRelativeEntry(value) && isPluginSubPath(value.slice(2));
}

/** A plugin route path: relative to `/v1/ext/<id>/`, without traversal, unsafe segments or a query. */
export function isPluginSubPath(value: unknown): value is string {
	if (!nonEmptyString(value)) return false;
	const withoutLeading = value.startsWith("/") ? value.slice(1) : value;

	return !(
		withoutLeading.length === 0 ||
		withoutLeading.startsWith("/") ||
		withoutLeading.includes("..") ||
		value.includes("\\") ||
		value.includes("?") ||
		value.includes("#") ||
		URL_SCHEME_PREFIX.test(value) ||
		hasControlCharacters(withoutLeading) ||
		withoutLeading.split("/").some((segment) => isUnsafeSegment(segment))
	);
}
