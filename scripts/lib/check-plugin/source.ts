/** Backend source checks: forbidden globals and host calls without a declared capability. */
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";

import { PLUGIN_OPERATION_CAPABILITIES } from "@reelvault/sdk/plugin";

import type { AddDiagnostic } from "./common";

const OPERATION_CAPABILITIES: Readonly<Record<string, string>> = PLUGIN_OPERATION_CAPABILITIES;

/** Host namespace/method → manifest capability. Exported for the contract test pinning it to the SDK host surface. */
export const HOST_CAPABILITIES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
	media: {
		get: "mediaRead",
		getRevision: "mediaRead",
		listEpisodeFilesBySeason: "mediaRead",
		listAllMediaFiles: "mediaRead",
		registerAnalyzer: "mediaAnalyzer",
	},
	mediaWrite: { move: "mediaWrite", rename: "mediaWrite", delete: "mediaWrite" },
	metadata: { get: "metadataRead", list: "metadataRead", findByExternalId: "metadataRead", findManyByExternalIds: "metadataRead" },
	history: { read: "historyRead", stats: "historyRead" },
	metadataWrite: { update: "metadataWrite", setUserRating: "metadataWrite", setTags: "metadataWrite", setWatched: "metadataWrite" },
	artifacts: { list: "artifactsRead", write: "artifactsWrite", deleteByKind: "artifactsWrite" },
	ffmpeg: { runAnalyse: "ffmpegRun", extractFrame: "ffmpegRun", extractSprite: "ffmpegRun" },
	providers: {
		register: "metadataProvider",
		list: "providerAccess",
		search: "providerAccess",
		getDetails: "providerAccess",
		getSeasonDetails: "providerAccess",
		resolveDetails: "providerAccess",
		discover: "providerAccess",
		getGenres: "providerAccess",
	},
	subtitles: { register: "subtitleProvider" },
	jobs: { register: "jobs", enqueue: "jobs", enqueueMany: "jobs" },
	tasks: { register: "jobs" },
	// Sentinel resolved per call site: `access: "public"` needs `httpPublicRoute`, any other (or unstated) access needs `httpRoute`.
	routes: { register: "route" },
	profilePolicies: { defineRule: "profilePolicy", getForProfile: "profilePolicy" },
	services: { provide: "pluginService", get: "pluginService", require: "pluginService", list: "pluginService" },
	storage: {
		get: "storage",
		set: "storage",
		update: "storage",
		delete: "storage",
		putBlob: "storage",
		getBlob: "storage",
		deleteBlob: "storage",
		list: "storage",
	},
	http: { fetch: "httpFetch" },
	markers: { list: "markers", set: "markers", clear: "markers" },
	events: { on: "eventHandler" },
	hooks: {
		beforeArtifactCreate: "eventHandler",
		beforeMediaRecognition: "eventHandler",
		beforeMetadataSave: "eventHandler",
		beforeUserRegister: "eventHandler",
		beforeUserLogin: "eventHandler",
		beforeUserCreate: "eventHandler",
		beforeUserDelete: "eventHandler",
		beforeProfileCreate: "eventHandler",
		beforeStreamInit: "eventHandler",
		beforeSeek: "eventHandler",
		beforeDownloadQueue: "eventHandler",
		beforeNotificationCreate: "eventHandler",
		beforeLibraryCreate: "eventHandler",
		beforeSettingsUpdate: "eventHandler",
	},
	operations: { before: "operation", after: "operation", around: "operation" },
	access: { register: "accessPolicy" },
	authProviders: { register: "authProvider" },
	playback: { authorize: "playbackAuthorize", terminate: "playbackAuthorize" },
	notifications: { create: "notification", createForAdmins: "notification" },
	notificationChannels: { register: "notificationChannel" },
	realtime: { broadcast: "eventHandler", sendToUser: "eventHandler", sendToProfile: "eventHandler", sendToSession: "eventHandler" },
	"realtime.rooms": { open: "realtimeRooms", get: "realtimeRooms", list: "realtimeRooms" },
};

/** Hard bounds: analysis of one plugin's sources must stay small and deterministic. */
export const MAX_SOURCE_FILE_BYTES = 256 * 1024;
export const MAX_SOURCE_FILES = 200;
export const MAX_SOURCE_LINE_LENGTH = 20_000;
/** Above the byte cap every character could be a token, so 300k is a safe hard ceiling. */
const MAX_TOKENS_PER_FILE = 300_000;

const CAPABILITY_FREE_NAMESPACES: ReadonlySet<string> = new Set(["logger", "config"]);
const EXCLUDED_DIRS: ReadonlySet<string> = new Set(["node_modules", "dist", "build", "coverage", ".git", "vendor"]);
const TOOLING_DIRS: ReadonlySet<string> = new Set(["scripts", "tests", "test", "__tests__", "spec"]);
const ALLOW_PATTERN = /\/\/\s*check-plugin:\s*allow\s+\S/;
const LINE_SPLIT_PATTERN = /\r?\n/;
const TS_FILE_PATTERN = /\.(?:ts|tsx)$/;
const MINIFIED_FILE_PATTERN = /\.min\.tsx?$/;
/** Test/spec file suffix, shared by the source scan and the test-presence check. */
export const TEST_FILE_PATTERN = /\.(?:test|spec)\.tsx?$/;
const IDENTIFIER_START_PATTERN = /[A-Za-z_$]/;
const IDENTIFIER_PART_PATTERN = /[A-Za-z0-9_$]/;
const WHITESPACE_PATTERN = /\s/;
const MODULE_SUGGESTIONS: ReadonlyArray<readonly [string, string]> = [
	["node:fs", "use host.storage instead"],
	["node:child_process", "use host.ffmpeg instead"],
	["node:net", "use host.http.fetch instead"],
];

interface Token {
	readonly kind: "name" | "string" | "punct";
	readonly text: string;
	readonly value: string;
	readonly line: number;
}

type TokenList = ReadonlyArray<Token | undefined>;

interface HostCall {
	readonly namespace: string;
	readonly method: string;
	readonly operationId: string | undefined;
	/** Literal `access` of an inline route object; undefined when unstated or not a literal. */
	readonly routeAccess: string | undefined;
}

export async function checkSources(pluginDir: string, capabilities: readonly string[], add: AddDiagnostic): Promise<void> {
	const declared = new Set<string>(capabilities);
	const files = (await sourceFiles(pluginDir, pluginDir)).filter((path) => isRuntimeSource(pluginDir, path)).toSorted();
	let analyzed = 0;

	for (const path of files) {
		const file = relative(pluginDir, path).split(sep).join("/");
		if (analyzed >= MAX_SOURCE_FILES) {
			const skipped = files.length - analyzed;
			add(
				"plugin.json",
				1,
				"warning",
				"SOURCE_FILE_LIMIT",
				`source analysis is limited to ${MAX_SOURCE_FILES} files; skipped ${skipped} ${skipped === 1 ? "file" : "files"}`,
			);
			break;
		}

		const info = await stat(path).catch(() => null);
		if (info === null || !info.isFile()) continue;
		if (info.size > MAX_SOURCE_FILE_BYTES) {
			add(
				file,
				1,
				"warning",
				"SOURCE_FILE_TOO_LARGE",
				`source file is ${info.size} bytes; skip analysis above ${MAX_SOURCE_FILE_BYTES} bytes`,
			);
			continue;
		}

		const text = await readFile(path, "utf8");
		analyzed += 1;
		checkSource(text, file, declared, add);
	}
}

/**
 * TypeScript 7 no longer exports the classic `createSourceFile` from the Bun
 * runtime, so this walks the TypeScript scanner's token stream and reconstructs
 * just the call/module shapes the checker needs. String literals and comments
 * are already excluded by the scanner.
 */
export function checkSource(text: string, file: string, declared: ReadonlySet<string>, add: AddDiagnostic): void {
	const lines = text.split(LINE_SPLIT_PATTERN);
	if (lines.some((line) => line.length > MAX_SOURCE_LINE_LENGTH)) {
		add(
			file,
			1,
			"warning",
			"SOURCE_FILE_MINIFIED",
			`source file has a line longer than ${MAX_SOURCE_LINE_LENGTH} characters and was skipped`,
		);
		return;
	}

	const parsed = parseTokens(text);
	if (parsed.truncated) {
		add(file, 1, "warning", "SOURCE_TOKENS_LIMIT", `source file exceeded ${MAX_TOKENS_PER_FILE} tokens and was skipped`);
		return;
	}
	const tokens = parsed.tokens;
	const aliasScan = hostAliases(tokens);
	const aliases = aliasScan.aliases;
	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index];
		if (token === undefined || ALLOW_PATTERN.test(lines[token.line - 1] ?? "")) continue;

		const forbidden = forbiddenMessage(tokens, index, aliases);
		if (forbidden !== undefined) {
			add(file, token.line, "error", "FORBIDDEN_API", forbidden);
			continue;
		}

		if (isPluginUiPath(file)) {
			const htmlSink = rawHtmlSinkMessage(tokens, index);
			if (htmlSink !== undefined) {
				add(file, token.line, "error", "FORBIDDEN_HTML_SINK", htmlSink);
				continue;
			}
		}

		const call =
			hostCall(tokens, index) ??
			aliasCall(tokens, index, aliases) ??
			hostValueCall(tokens, index, aliasScan.hostTokenIndexes) ??
			aliasValueCall(tokens, index, aliases);
		if (call !== undefined) checkHostCall(call, declared, file, token.line, add);
	}
}

interface TokenResult {
	readonly tokens: Array<Token | undefined>;
	readonly truncated: boolean;
}

/**
 * Small lexical scanner: identifiers, punctuation and string literals, with
 * comments skipped. Unlike the TypeScript 7 scanner it always advances, so a
 * `#` inside a template literal cannot trap it in a zero-width token loop.
 * Template `${...}` interpolations are tokenized as code (matching the
 * plugin-template checker), and a regex literal's contents are scanned as
 * code too — but its delimiters never enter comment mode, so a `//` inside
 * a regex cannot hide the rest of the line.
 */
function parseTokens(text: string): TokenResult {
	const state: LexState = { tokens: [], templateFrames: [], index: 0, line: 1, truncated: false };
	while (state.index < text.length && !state.truncated) {
		if (state.templateFrames.at(-1)?.kind === "template") {
			consumeTemplateChunk(text, state);
			continue;
		}
		if (skipTrivia(text, state)) continue;
		if (consumeIdentifier(text, state)) continue;
		if (consumeString(text, state)) continue;

		const char = text[state.index] ?? "";
		if (char === "/" && regexAllowedAfterPreviousToken(state)) {
			consumeRegex(text, state);
			continue;
		}
		const tokenLine = state.line;
		state.index += 1;
		trackInterpolationBrace(state, char);
		emitToken(state, "punct", char, char, tokenLine);
	}

	return { tokens: state.tokens, truncated: state.truncated };
}

/** Keeps interpolation brace depth current; the `}` that empties it resumes template text. */
function trackInterpolationBrace(state: LexState, char: string): void {
	const frame = state.templateFrames.at(-1);
	if (frame?.kind !== "interpolation") return;
	if (char === "{") frame.braceDepth += 1;
	else if (char === "}" && frame.braceDepth === 0) state.templateFrames.pop();
	else if (char === "}") frame.braceDepth -= 1;
}

const REGEX_PREFIX_KEYWORDS: ReadonlySet<string> = new Set([
	"return",
	"typeof",
	"case",
	"delete",
	"void",
	"in",
	"of",
	"instanceof",
	"new",
	"yield",
	"await",
	"throw",
	"else",
	"do",
]);

/**
 * A `/` opens a regex literal only where an operand can start: after an
 * operator/opening punctuator or a keyword that takes a unary operand.
 * After a value (name, string, a numeric literal's digit tail, postfix
 * `++`/`--`, `)`, `]`, `}`) it is division.
 */
function regexAllowedAfterPreviousToken(state: LexState): boolean {
	for (let index = state.tokens.length - 1; index >= 0; index -= 1) {
		const token = state.tokens[index];
		if (token === undefined) continue;
		if (token.kind === "string") return false;
		if (token.kind === "name") return REGEX_PREFIX_KEYWORDS.has(token.text);
		// Digits lex as single punctuators, so a trailing digit is a numeric
		// literal value (`10 / 2`), and a doubled `+`/`-` is postfix (`i++ / 2`).
		if (token.text.length === 1 && token.text >= "0" && token.text <= "9") return false;
		if (token.text === "+" || token.text === "-") {
			const before = previousToken(state, index);
			if (before?.kind === "punct" && before.text === token.text) return false;
		}

		return token.text !== ")" && token.text !== "]" && token.text !== "}";
	}

	return true;
}

function previousToken(state: LexState, beforeIndex: number): Token | undefined {
	for (let index = beforeIndex - 1; index >= 0; index -= 1) {
		const token = state.tokens[index];
		if (token !== undefined) return token;
	}

	return undefined;
}

/**
 * Consumes a regex literal: the delimiters and flags are dropped, the
 * contents are emitted as code tokens (the template checker's documented
 * trade-off), and `\` escapes plus `[...]` classes are honored so neither
 * an escaped or class `/` closes the literal nor starts a comment. An
 * unterminated literal (newline first) bails back to normal lexing, so a
 * misclassified division cannot swallow the rest of the line silently.
 */
function consumeRegex(text: string, state: LexState): void {
	state.index += 1;
	let inClass = false;
	while (state.index < text.length) {
		const current = text[state.index] ?? "";
		if (current === "\n") return;
		if (current === "\\") {
			emitToken(state, "punct", "\\", "\\", state.line);
			state.index += 1;
			const escaped = text[state.index] ?? "";
			if (escaped === "") return;
			if (escaped === "\n") {
				state.line += 1;
				state.index += 1;
				return;
			}
			emitToken(state, "punct", escaped, escaped, state.line);
			state.index += 1;
			continue;
		}
		if (current === "/" && !inClass) {
			state.index += 1;
			break;
		}
		if (current === "[") inClass = true;
		else if (current === "]") inClass = false;
		if (IDENTIFIER_START_PATTERN.test(current)) {
			const start = state.index;
			const tokenLine = state.line;
			while (state.index < text.length && IDENTIFIER_PART_PATTERN.test(text[state.index] ?? "")) state.index += 1;
			const raw = text.slice(start, state.index);
			emitToken(state, "name", raw, raw, tokenLine);
			continue;
		}
		emitToken(state, "punct", current, current, state.line);
		state.index += 1;
	}
	while (state.index < text.length && IDENTIFIER_PART_PATTERN.test(text[state.index] ?? "")) state.index += 1;
}

/**
 * Suspended template state: a template-text frame, or an interpolation code
 * frame counting the `{` braces opened inside it (`${ {a: 1} }` needs two
 * closes before the template text resumes).
 */
type LexFrame = { readonly kind: "template" } | { kind: "interpolation"; braceDepth: number };

interface LexState {
	readonly tokens: Array<Token | undefined>;
	readonly templateFrames: LexFrame[];
	index: number;
	line: number;
	truncated: boolean;
}

function emitToken(state: LexState, kind: Token["kind"], raw: string, value: string, line: number): void {
	if (state.tokens.length >= MAX_TOKENS_PER_FILE) {
		state.tokens.length = 0;
		state.truncated = true;
		return;
	}
	state.tokens.push({ kind, text: raw, value, line });
}

function skipTrivia(text: string, state: LexState): boolean {
	const char = text[state.index] ?? "";
	if (char === "\n") {
		state.line += 1;
		state.index += 1;
		return true;
	}
	if (WHITESPACE_PATTERN.test(char)) {
		state.index += 1;
		return true;
	}
	if (char === "/" && text[state.index + 1] === "/") {
		while (state.index < text.length && text[state.index] !== "\n") state.index += 1;
		return true;
	}
	if (char === "/" && text[state.index + 1] === "*") {
		state.index += 2;
		while (state.index < text.length && !(text[state.index] === "*" && text[state.index + 1] === "/")) {
			if (text[state.index] === "\n") state.line += 1;
			state.index += 1;
		}
		state.index = Math.min(text.length, state.index + 2);
		return true;
	}

	return false;
}

function consumeIdentifier(text: string, state: LexState): boolean {
	const start = state.index;
	if (!IDENTIFIER_START_PATTERN.test(text[start] ?? "")) return false;
	while (state.index < text.length && IDENTIFIER_PART_PATTERN.test(text[state.index] ?? "")) state.index += 1;
	const raw = text.slice(start, state.index);
	emitToken(state, "name", raw, raw, state.line);

	return true;
}

function consumeString(text: string, state: LexState): boolean {
	const quote = text[state.index] ?? "";
	if (quote === "`") {
		state.templateFrames.push({ kind: "template" });
		state.index += 1;
		consumeTemplateChunk(text, state);

		return true;
	}
	if (quote !== '"' && quote !== "'") return false;
	const start = state.index;
	const tokenLine = state.line;
	state.index += 1;
	let value = "";
	while (state.index < text.length) {
		const current = text[state.index] ?? "";
		if (current === quote) {
			state.index += 1;
			break;
		}
		if (current === "\\") {
			value += decodeEscape(text[state.index + 1] ?? "");
			state.index += 2;
			continue;
		}
		if (current === "\n") state.line += 1;
		value += current;
		state.index += 1;
	}
	emitToken(state, "string", text.slice(start, state.index), value, tokenLine);

	return true;
}

/**
 * Consumes one template-text chunk (from just after a backtick or an
 * interpolation close) up to the closing backtick or the next `${`. The
 * chunk is emitted as a string token; `${` additionally emits its punct
 * token and pushes an interpolation frame so the main loop tokenizes the
 * interpolated code with full nesting (objects, strings, nested templates).
 */
function consumeTemplateChunk(text: string, state: LexState): void {
	const chunkStart = state.index;
	const tokenLine = state.line;
	let value = "";
	while (state.index < text.length) {
		const current = text[state.index] ?? "";
		if (current === "`") {
			state.index += 1;
			state.templateFrames.pop();
			emitToken(state, "string", text.slice(chunkStart, state.index), value, tokenLine);

			return;
		}
		if (current === "$" && text[state.index + 1] === "{") {
			emitToken(state, "string", text.slice(chunkStart, state.index), value, tokenLine);
			emitToken(state, "punct", "${", "${", state.line);
			state.index += 2;
			state.templateFrames.push({ kind: "interpolation", braceDepth: 0 });

			return;
		}
		if (current === "\\") {
			const escaped = text[state.index + 1] ?? "";
			if (escaped === "\n") state.line += 1;
			value += decodeEscape(escaped);
			state.index += 2;
			continue;
		}
		if (current === "\n") state.line += 1;
		value += current;
		state.index += 1;
	}
	state.templateFrames.pop();
	emitToken(state, "string", text.slice(chunkStart, state.index), value, tokenLine);
}

function decodeEscape(character: string): string {
	if (character === "n") return "\n";
	if (character === "r") return "\r";
	if (character === "t") return "\t";

	return character;
}

function isName(token: Token | undefined, name: string): boolean {
	return token?.kind === "name" && token.text === name;
}

function isPunctuation(token: Token | undefined, punctuation: string): boolean {
	return token?.kind === "punct" && token.text === punctuation;
}

/** A `(` at `cursor`, allowing the optional-call form `?.(` (lexed as separate `?` and `.` tokens). */
function isCallAt(tokens: TokenList, cursor: number): boolean {
	let index = cursor;
	if (isPunctuation(tokens[index], "?") && isPunctuation(tokens[index + 1], ".")) index += 2;

	return isPunctuation(tokens[index], "(");
}

function forbiddenMessage(tokens: TokenList, index: number, aliases: ReadonlyMap<string, HostAlias>): string | undefined {
	const token = tokens[index];
	if (token === undefined) return undefined;
	const previous = tokens[index - 1];
	const isCall = isCallAt(tokens, index + 1);
	const isBare = !(isPunctuation(previous, ".") || isPunctuation(previous, "?"));

	const globalForbidden = forbiddenGlobalMessage(tokens, index);
	if (globalForbidden !== undefined) return globalForbidden;

	if (isName(token, "fetch") && isCall && isBare && !isHostFetchAlias(aliases, token.text, index))
		return "bare fetch( is not allowed; use host.http.fetch (declare httpFetch)";
	if (isName(token, "eval") && isCall && isBare) return "eval( is not allowed; use declarative schema nodes";
	if (isName(token, "new") && isName(tokens[index + 1], "Function") && isCallAt(tokens, index + 2))
		return "new Function( is not allowed; use declarative schema nodes";
	const member = readHostSegment(tokens, index + 1);
	if (isName(token, "Bun") && isBare && member?.name === "spawn")
		return "Bun.spawn is not allowed; use host.ffmpeg (declare ffmpegRun) or host.http.fetch (declare httpFetch)";
	if (isName(token, "Bun") && isBare && member?.name === "connect")
		return "Bun.connect is not allowed; use host.http.fetch (declare httpFetch)";
	if (isName(token, "process") && isBare && member?.name === "env") return "process.env is not allowed; use host.config";

	if (token.kind === "string") {
		if (!isModuleSpecifier(tokens, index)) return undefined;
		for (const [moduleName, suggestion] of MODULE_SUGGESTIONS) {
			if (token.value === moduleName || token.value.startsWith(`${moduleName}/`))
				return `${moduleName} imports are not allowed; ${suggestion}`;
		}
	}

	return undefined;
}

const HTML_SINK_HINT = "build DOM nodes and set textContent";

function isPluginUiPath(file: string): boolean {
	return file === "ui" || file.startsWith("ui/");
}

/** True for an assignment (`=`, `+=`, …) at `index`, not an equality comparison (`==`, `===`). */
function isAssignmentAt(tokens: TokenList, index: number): boolean {
	const token = tokens[index];
	if (isPunctuation(token, "=")) return !isPunctuation(tokens[index + 1], "=");
	if (token?.kind !== "punct") return false;

	return ["+", "-", "*", "/", "%", "&", "|", "^"].includes(token.text) && isPunctuation(tokens[index + 1], "=");
}

/**
 * Raw HTML sinks in plugin UI run in the host page's origin, so a single
 * interpolated value is stored XSS there. UI code must build DOM nodes and
 * assign textContent instead.
 */
function rawHtmlSinkMessage(tokens: TokenList, index: number): string | undefined {
	const token = tokens[index];
	if (token === undefined) return undefined;

	if (token.kind === "string") {
		if (
			(token.value === "innerHTML" || token.value === "outerHTML" || token.value === "srcdoc") &&
			isPunctuation(tokens[index - 1], "[") &&
			isPunctuation(tokens[index + 1], "]") &&
			isAssignmentAt(tokens, index + 2)
		)
			return `${token.value} assignment is not allowed in plugin UI; ${HTML_SINK_HINT}`;

		return undefined;
	}
	if (token.kind !== "name") return undefined;

	if (token.text === "dangerouslySetInnerHTML") return `dangerouslySetInnerHTML is not allowed in plugin UI; ${HTML_SINK_HINT}`;
	if (token.text === "innerHTML" || token.text === "outerHTML" || token.text === "srcdoc" || token.text === "srcDoc") {
		if (isAssignmentAt(tokens, index + 1)) return `${token.text} assignment is not allowed in plugin UI; ${HTML_SINK_HINT}`;
		return undefined;
	}
	if (
		(token.text === "insertAdjacentHTML" ||
			token.text === "createContextualFragment" ||
			token.text === "setHTMLUnsafe" ||
			token.text === "parseHTMLUnsafe") &&
		isCallAt(tokens, index + 1)
	)
		return `${token.text}( is not allowed in plugin UI; ${HTML_SINK_HINT}`;
	if (
		token.text === "document" &&
		isPunctuation(tokens[index + 1], ".") &&
		(isName(tokens[index + 2], "write") || isName(tokens[index + 2], "writeln")) &&
		isCallAt(tokens, index + 3)
	)
		return "document.write( is not allowed in plugin UI; build DOM nodes and set textContent";

	return undefined;
}

/** True when the called `fetch` was bound from the host (`const { fetch } = host.http`), so it is not the global. */
function isHostFetchAlias(aliases: ReadonlyMap<string, HostAlias>, name: string, callIndex: number): boolean {
	const alias = aliases.get(name);

	return alias?.method === "fetch" && callIndex > alias.sourceIndex;
}

/**
 * `globalThis.<api>` / `window.<api>` (dot, bracket or optional forms) reach the
 * same globals as the bare names, so they normalize to the bare-name diagnostics.
 * Anchored at the global-object token so the member token does not double-report.
 */
function forbiddenGlobalMessage(tokens: TokenList, index: number): string | undefined {
	if (!(isName(tokens[index], "globalThis") || isName(tokens[index], "window"))) return undefined;
	const previous = tokens[index - 1];
	if (isPunctuation(previous, ".") || isPunctuation(previous, "?")) return undefined;

	const member = readHostSegment(tokens, index + 1);
	if (member === undefined) return undefined;
	const bunMember = member.name === "Bun" ? readHostSegment(tokens, member.next) : undefined;

	let message: string | undefined;
	if (member.name === "fetch" && isCallAt(tokens, member.next))
		message = "bare fetch( is not allowed; use host.http.fetch (declare httpFetch)";
	else if (member.name === "eval" && isCallAt(tokens, member.next)) message = "eval( is not allowed; use declarative schema nodes";
	else if (member.name === "Function" && isName(previous, "new") && isCallAt(tokens, member.next))
		message = "new Function( is not allowed; use declarative schema nodes";
	else if (bunMember?.name === "spawn")
		message = "Bun.spawn is not allowed; use host.ffmpeg (declare ffmpegRun) or host.http.fetch (declare httpFetch)";
	else if (bunMember?.name === "connect") message = "Bun.connect is not allowed; use host.http.fetch (declare httpFetch)";
	else if (member.name === "process" && readHostSegment(tokens, member.next)?.name === "env")
		message = "process.env is not allowed; use host.config";

	return message;
}

function isModuleSpecifier(tokens: TokenList, index: number): boolean {
	const previous = tokens[index - 1];
	if (isName(previous, "from") || isName(previous, "import")) return true;
	if (!isPunctuation(previous, "(")) return false;

	return isName(tokens[index - 2], "import") || isName(tokens[index - 2], "require");
}

function hostCall(tokens: TokenList, index: number): HostCall | undefined {
	if (!isName(tokens[index], "host")) return undefined;

	const first = readHostSegment(tokens, index + 1);
	const second = first === undefined ? undefined : readHostSegment(tokens, first.next);
	if (first === undefined || second === undefined) return undefined;

	let namespace = first.name;
	let method = second.name;
	let cursor = second.next;
	// `host.realtime.rooms.<method>(` is the one three-segment host namespace.
	const third = readHostSegment(tokens, cursor);
	let methodFromThirdSegment = false;
	if (third !== undefined) {
		if (isFunctionInvocationSegment(third.name) && !Object.hasOwn(HOST_CAPABILITIES, `${first.name}.${second.name}`)) {
			// `host.http.fetch.bind(...)`: the invocation helper applies to the method itself.
			cursor = third.next;
		} else {
			namespace = `${first.name}.${second.name}`;
			method = third.name;
			cursor = third.next;
			methodFromThirdSegment = true;
		}
	}
	if (methodFromThirdSegment) {
		const extra = readHostSegment(tokens, cursor);
		if (extra !== undefined && isFunctionInvocationSegment(extra.name)) cursor = extra.next;
	}

	return finishHostCall(tokens, cursor, namespace, method);
}

/** `bind` / `call` / `apply`: invoking a host method through Function.prototype still invokes that method. */
function isFunctionInvocationSegment(name: string): boolean {
	return name === "bind" || name === "call" || name === "apply";
}

/** Builds the call once the namespace/method and the cursor just past them are known. */
function finishHostCall(tokens: TokenList, cursor: number, namespace: string, method: string): HostCall | undefined {
	// `host.http.fetch?.(...)` and `host.http.fetch<T>?.(...)` are calls too; the lexer
	// emits the optional-call mark as separate `?` and `.` punctuation tokens.
	let openIndex = cursor;
	if (isPunctuation(tokens[openIndex], "?") && isPunctuation(tokens[openIndex + 1], ".")) openIndex += 2;
	openIndex = skipTypeArguments(tokens, openIndex);
	if (isPunctuation(tokens[openIndex], "?") && isPunctuation(tokens[openIndex + 1], ".")) openIndex += 2;
	if (!isPunctuation(tokens[openIndex], "(")) return undefined;

	const firstArgument = tokens[openIndex + 1];
	const operationId = namespace === "operations" && firstArgument?.kind === "string" ? firstArgument.value : undefined;
	const routeAccess = namespace === "routes" && method === "register" ? routeAccessValue(tokens, openIndex) : undefined;

	return { namespace, method, operationId, routeAccess };
}

/** A variable assigned a host namespace (`const h = host.http`) or a host method (`const f = host.http.fetch`). */
interface HostAlias {
	readonly namespace: string;
	/** Set when the variable holds one method, not the whole namespace. */
	readonly method: string | undefined;
	/** Token index of the assignment name; the alias only applies to calls after it. */
	readonly sourceIndex: number;
}

/**
 * Lexical alias scan: `name = host.<path>` where the path ends the assignment
 * (not a call), with an optional `: Type` annotation before the `=`, an
 * optional `as Type` cast or `satisfies Type` check after the path, and the
 * assignment ending at a statement boundary (`; , ) ] }` or the end of the
 * line). Plain destructuring from a host namespace (`const { fetch } = host.http`)
 * binds the same aliases as the equivalent member assignments. Aliases are
 * file-global after their assignment (the last assignment wins): shadowing
 * and reassignment are not tracked. Deliberately narrow -- values passed
 * through parameters or returned from helpers, computed keys, nested patterns
 * and rest elements are not tracked; those references stay unchecked, like any
 * other indirect access the token scan cannot resolve.
 */
interface HostAliasScan {
	readonly aliases: ReadonlyMap<string, HostAlias>;
	/** Token index of each `host` that is an alias assignment's right-hand side. */
	readonly hostTokenIndexes: ReadonlySet<number>;
}

/** One name bound by an alias assignment; `key` is the destructured property, absent for `const f = ...`. */
interface AliasBinding {
	readonly name: string;
	readonly key: string | undefined;
	readonly sourceIndex: number;
}

function hostAliases(tokens: TokenList): HostAliasScan {
	const aliases = new Map<string, HostAlias>();
	const hostTokenIndexes = new Set<number>();
	const bracePairs = matchingBracePairs(tokens);
	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index];
		if (token === undefined) continue;

		const bindings = aliasBindings(tokens, index, bracePairs);
		if (bindings === undefined) continue;

		let cursor = bindings.after;
		if (!(isPunctuation(tokens[cursor], "=") && isName(tokens[cursor + 1], "host"))) continue;
		const hostIndex = cursor + 1;

		const path = readHostPath(tokens, hostIndex + 1);
		if (path.segments.length === 0) continue;
		cursor = path.next;
		while (isName(tokens[cursor], "as") || isName(tokens[cursor], "satisfies")) cursor = skipTypeTokens(tokens, cursor + 1);
		// Only a completed assignment counts: a call, a longer path, or a type
		// argument list belongs to a different expression.
		if (!isAssignmentBoundary(tokens, cursor)) continue;

		const base = resolveHostAlias(path.segments, index);
		if (base === undefined) continue;
		for (const binding of bindings.list) {
			const alias =
				binding.key === undefined
					? { ...base, sourceIndex: binding.sourceIndex }
					: resolveDestructuredAlias(base, binding.key, binding.sourceIndex);
			if (alias === undefined) continue;
			aliases.set(binding.name, alias);
			hostTokenIndexes.add(hostIndex);
		}
	}

	return { aliases, hostTokenIndexes };
}

/** Every `{`/`}` pair in one pass, so matching a closing brace never rescans the file. */
function matchingBracePairs(tokens: TokenList): ReadonlyMap<number, number> {
	const openStack: number[] = [];
	const pairs = new Map<number, number>();
	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index];
		if (isPunctuation(token, "{") || isPunctuation(token, "${")) openStack.push(index);
		else if (isPunctuation(token, "}")) {
			const open = openStack.pop();
			if (open !== undefined) pairs.set(index, open);
		}
	}
	return pairs;
}

/** The names bound at `index` (a plain name or a destructuring pattern), and where the assignment's `=` may start. */
function aliasBindings(
	tokens: TokenList,
	index: number,
	bracePairs: ReadonlyMap<number, number>,
): { list: AliasBinding[]; after: number } | undefined {
	const token = tokens[index];
	if (token === undefined) return undefined;

	if (token.kind === "name" && !isPunctuation(tokens[index - 1], ".") && !isPunctuation(tokens[index - 1], "?")) {
		const after = isPunctuation(tokens[index + 1], ":") ? skipTypeTokens(tokens, index + 2) : index + 1;
		return { list: [{ name: token.text, key: undefined, sourceIndex: index }], after };
	}

	if (!isPunctuation(token, "}")) return undefined;
	// Only a `}` ending a destructuring assignment can bind aliases; checking the
	// assignment first skips ordinary closing braces without touching the pair map.
	const after = isPunctuation(tokens[index + 1], ":") ? skipTypeTokens(tokens, index + 2) : index + 1;
	if (!(isPunctuation(tokens[after], "=") && isName(tokens[after + 1], "host"))) return undefined;
	const open = bracePairs.get(index);
	if (open === undefined) return undefined;
	// A `{` right after `:` is a type annotation (`const opts: { fetch: F } = host.http`), not a pattern.
	if (isPunctuation(tokens[open - 1], ":")) return undefined;
	const list = destructuredBindings(tokens, open, index);
	if (list.length === 0) return undefined;

	return { list, after };
}

/** The plain property bindings of a destructuring pattern (`{ fetch }` / `{ fetch: f }`); rest and nested patterns are skipped. */
function destructuredBindings(tokens: TokenList, openIndex: number, closeIndex: number): AliasBinding[] {
	const bindings: AliasBinding[] = [];
	let depth = 0;
	let start = openIndex + 1;
	for (let index = openIndex + 1; index <= closeIndex; index += 1) {
		const token = tokens[index];
		if (index < closeIndex && token !== undefined) {
			if (isPunctuation(token, "(") || isPunctuation(token, "[") || isPunctuation(token, "{")) {
				depth += 1;
				continue;
			}
			if (isPunctuation(token, ")") || isPunctuation(token, "]") || isPunctuation(token, "}")) {
				depth -= 1;
				continue;
			}
		}
		if (depth !== 0 || (index !== closeIndex && !isPunctuation(token, ","))) continue;

		const binding = readBinding(tokens, start, index);
		if (binding !== undefined) bindings.push(binding);
		start = index + 1;
	}

	return bindings;
}

/** One pattern entry: a name/string key, optionally renamed with `: name`; a rest element or nested pattern yields nothing. */
function readBinding(tokens: TokenList, start: number, end: number): AliasBinding | undefined {
	if (isPunctuation(tokens[start], ".") || start >= end) return undefined;
	const first = tokens[start];
	let key: string | undefined;
	if (first?.kind === "name") key = first.text;
	else if (first?.kind === "string") key = first.value;
	if (key === undefined) return undefined;

	if (isPunctuation(tokens[start + 1], ":")) {
		const name = tokens[start + 2];
		if (name?.kind !== "name" || start + 2 >= end) return undefined;

		return { name: name.text, key, sourceIndex: start + 2 };
	}

	if (first?.kind !== "name") return undefined;

	return { name: first.text, key, sourceIndex: start };
}

/** The alias a destructured property binds: `{ fetch } = host.http` is `fetch = host.http.fetch`. */
function resolveDestructuredAlias(base: HostAlias, property: string, sourceIndex: number): HostAlias | undefined {
	if (base.method !== undefined) return undefined;
	if (Object.hasOwn(HOST_CAPABILITIES, `${base.namespace}.${property}`)) {
		return { namespace: `${base.namespace}.${property}`, method: undefined, sourceIndex };
	}
	if (!knownHostMethod(base.namespace, property)) return undefined;

	return { namespace: base.namespace, method: property, sourceIndex };
}

/** Up to three `.name` / `["name"]` segments of a host path starting at `cursor`. */
function readHostPath(tokens: TokenList, cursor: number): { segments: string[]; next: number } {
	const segments: string[] = [];
	let index = cursor;
	while (segments.length < 3) {
		const segment = readHostSegment(tokens, index);
		if (segment === undefined) break;
		segments.push(segment.name);
		index = segment.next;
	}

	return { segments, next: index };
}

/**
 * Skips type tokens (a `: Type` annotation or an `as Type` cast) starting at
 * `start`; returns the first token that is not part of the type -- a
 * statement punctuation at depth 0, or a token on a later line than its
 * predecessor (the type ended at the line's end).
 */
function skipTypeTokens(tokens: TokenList, start: number): number {
	let angle = 0;
	let paren = 0;
	let bracket = 0;
	let brace = 0;
	for (let index = start; index < tokens.length; index += 1) {
		const token = tokens[index];
		if (token === undefined) return tokens.length;
		if (isPunctuation(token, "=") && isPunctuation(tokens[index + 1], ">")) {
			index += 1;
			continue;
		}
		if (angle + paren + bracket + brace === 0) {
			if (
				isPunctuation(token, "=") ||
				isPunctuation(token, ";") ||
				isPunctuation(token, ",") ||
				isPunctuation(token, ")") ||
				isPunctuation(token, "]") ||
				isPunctuation(token, "}")
			)
				return index;
			if (index > start && token.line > (tokens[index - 1]?.line ?? token.line)) return index;
		}
		if (isPunctuation(token, "<")) angle += 1;
		else if (isPunctuation(token, ">")) angle = Math.max(0, angle - 1);
		else if (isPunctuation(token, "(")) paren += 1;
		else if (isPunctuation(token, ")")) paren = Math.max(0, paren - 1);
		else if (isPunctuation(token, "[")) bracket += 1;
		else if (isPunctuation(token, "]")) bracket = Math.max(0, bracket - 1);
		else if (isPunctuation(token, "{")) brace += 1;
		else if (isPunctuation(token, "}")) brace = Math.max(0, brace - 1);
	}

	return tokens.length;
}

/** True when the token at `end` closes the assignment: `; , ) ] }`, EOF, or a new statement starting on a later line. */
function isAssignmentBoundary(tokens: TokenList, end: number): boolean {
	const terminator = tokens[end];
	if (terminator === undefined) return true;
	if (
		isPunctuation(terminator, ";") ||
		isPunctuation(terminator, ",") ||
		isPunctuation(terminator, ")") ||
		isPunctuation(terminator, "]") ||
		isPunctuation(terminator, "}")
	)
		return true;
	if (terminator.kind === "punct") return false;

	return terminator.line > (tokens[end - 1]?.line ?? terminator.line);
}

function resolveHostAlias(segments: readonly string[], sourceIndex: number): HostAlias | undefined {
	// The length guards make every destructured segment present.
	if (segments.length === 1) {
		const [first] = segments;
		return { namespace: first, method: undefined, sourceIndex };
	}
	if (segments.length === 2) {
		const [first, second] = segments;
		if (Object.hasOwn(HOST_CAPABILITIES, `${first}.${second}`)) return { namespace: `${first}.${second}`, method: undefined, sourceIndex };

		return { namespace: first, method: second, sourceIndex };
	}
	if (segments.length === 3) {
		const [first, second, third] = segments;

		return { namespace: `${first}.${second}`, method: third, sourceIndex };
	}

	return undefined;
}

/** A bare alias name called as `alias.<method>(...)` (namespace) or `alias(...)` (method), dot or bracket form. */
function aliasCall(tokens: TokenList, index: number, aliases: ReadonlyMap<string, HostAlias>): HostCall | undefined {
	const token = tokens[index];
	if (token?.kind !== "name") return undefined;
	if (isPunctuation(tokens[index - 1], ".") || isPunctuation(tokens[index - 1], "?")) return undefined;
	const alias = aliases.get(token.text);
	if (alias === undefined || index <= alias.sourceIndex) return undefined;

	if (alias.method !== undefined) {
		const invocation = readHostSegment(tokens, index + 1);
		const cursor = invocation !== undefined && isFunctionInvocationSegment(invocation.name) ? invocation.next : index + 1;

		return finishHostCall(tokens, cursor, alias.namespace, alias.method);
	}

	const first = readHostSegment(tokens, index + 1);
	if (first === undefined) return undefined;

	let namespace = alias.namespace;
	let method = first.name;
	let cursor = first.next;
	// `rooms.<method>(` through a `realtime` alias is the three-segment namespace again.
	const second = readHostSegment(tokens, cursor);
	let methodFromSecondSegment = false;
	if (second !== undefined) {
		if (isFunctionInvocationSegment(second.name) && !Object.hasOwn(HOST_CAPABILITIES, `${alias.namespace}.${first.name}`)) {
			cursor = second.next;
		} else {
			namespace = `${alias.namespace}.${first.name}`;
			method = second.name;
			cursor = second.next;
			methodFromSecondSegment = true;
		}
	}
	if (methodFromSecondSegment) {
		const extra = readHostSegment(tokens, cursor);
		if (extra !== undefined && isFunctionInvocationSegment(extra.name)) cursor = extra.next;
	}

	return finishHostCall(tokens, cursor, namespace, method);
}

/**
 * A host method handed over as a value (`items.map(host.http.fetch)`): the
 * receiver invokes it, so the capability is required exactly as for a direct
 * call. Deliberately narrow -- the reference must sit in an argument, element,
 * assignment, return or ternary-branch position (delimited by `, ) ] } ; :`) and
 * must not be the right-hand side of a tracked alias assignment (those are
 * checked at their call sites) or a `typeof` type reference. A namespace
 * object alone (`host.realtime.rooms`) names no single method and is skipped.
 */
function hostValueCall(tokens: TokenList, index: number, aliasHostTokenIndexes: ReadonlySet<number>): HostCall | undefined {
	if (!isName(tokens[index], "host") || aliasHostTokenIndexes.has(index) || !isValueContext(tokens, index)) return undefined;

	const first = readHostSegment(tokens, index + 1);
	const second = first === undefined ? undefined : readHostSegment(tokens, first.next);
	if (first === undefined || second === undefined) return undefined;

	let namespace = first.name;
	let method = second.name;
	let cursor = second.next;
	if (Object.hasOwn(HOST_CAPABILITIES, `${first.name}.${second.name}`)) {
		const third = readHostSegment(tokens, cursor);
		if (third === undefined) return undefined;
		namespace = `${first.name}.${second.name}`;
		method = third.name;
		cursor = third.next;
	}
	cursor = skipTypeArguments(tokens, cursor);
	if (readHostSegment(tokens, cursor) !== undefined) return undefined;
	cursor = skipValueSuffix(tokens, cursor);
	if (!isValueTerminator(tokens[cursor])) return undefined;

	return { namespace, method, operationId: undefined, routeAccess: undefined };
}

/** The alias form of {@link hostValueCall}: `items.map(f)` / `items.map(h.fetch)`. */
function aliasValueCall(tokens: TokenList, index: number, aliases: ReadonlyMap<string, HostAlias>): HostCall | undefined {
	const token = tokens[index];
	if (token?.kind !== "name" || isPunctuation(tokens[index - 1], ".") || isPunctuation(tokens[index - 1], "?")) return undefined;
	const alias = aliases.get(token.text);
	if (alias === undefined || index <= alias.sourceIndex || !isValueContext(tokens, index)) return undefined;

	if (alias.method !== undefined) {
		if (readHostSegment(tokens, index + 1) !== undefined) return undefined;
		if (!isValueTerminator(tokens[skipValueSuffix(tokens, index + 1)])) return undefined;

		return { namespace: alias.namespace, method: alias.method, operationId: undefined, routeAccess: undefined };
	}

	const first = readHostSegment(tokens, index + 1);
	if (first === undefined) return undefined;

	let namespace = alias.namespace;
	let method = first.name;
	let cursor = first.next;
	if (Object.hasOwn(HOST_CAPABILITIES, `${alias.namespace}.${first.name}`)) {
		const second = readHostSegment(tokens, cursor);
		if (second === undefined) return undefined;
		namespace = `${alias.namespace}.${first.name}`;
		method = second.name;
		cursor = second.next;
	}
	cursor = skipTypeArguments(tokens, cursor);
	if (readHostSegment(tokens, cursor) !== undefined) return undefined;
	cursor = skipValueSuffix(tokens, cursor);
	if (!isValueTerminator(tokens[cursor])) return undefined;

	return { namespace, method, operationId: undefined, routeAccess: undefined };
}

/** Skips trailing `!` assertions and `as`/`satisfies` type suffixes after a value reference (`host.http.fetch as F`, `f!`). */
function skipValueSuffix(tokens: TokenList, cursor: number): number {
	let index = cursor;
	while (isPunctuation(tokens[index], "!") || isName(tokens[index], "as") || isName(tokens[index], "satisfies")) {
		if (isPunctuation(tokens[index], "!")) index += 1;
		else index = skipTypeTokens(tokens, index + 1);
	}

	return index;
}

/** True when the token before `index` puts the reference in a value (not type or declaration) position. */
function isValueContext(tokens: TokenList, index: number): boolean {
	const previous = tokens[index - 1];
	if (previous === undefined) return false;
	if (isName(previous, "return") || isName(previous, "yield")) return true;
	if (isPunctuation(previous, "(")) {
		// The parens of an if/while/switch/for test only read the reference, never
		// invoke it -- unless the parenthesized reference itself is called:
		// `if ((host.http.fetch)(url))`. Parenthesized tests may nest.
		let open = index - 1;
		while (isPunctuation(tokens[open - 1], "(")) open -= 1;
		const beforeParen = tokens[open - 1];
		if (isName(beforeParen, "if") || isName(beforeParen, "while") || isName(beforeParen, "switch") || isName(beforeParen, "for"))
			return isInvokedAfterParens(tokens, index - 1, open);

		return true;
	}
	if (isPunctuation(previous, ",") || isPunctuation(previous, "[") || isPunctuation(previous, "{") || isPunctuation(previous, ":"))
		return true;
	if (isPunctuation(previous, "=") || isPunctuation(previous, "?") || isPunctuation(previous, "${")) return true;

	// An arrow body: `() => host.http.fetch`.
	return isPunctuation(previous, ">") && isPunctuation(tokens[index - 2], "=");
}

/**
 * True when the parenthesized expression opened at `openIndex` is invoked right
 * after it closes -- `(host.http.fetch)(url)` or `(host.http.fetch)?.()`.
 * `testIndex` is the `(` of the enclosing if/while/switch/for test: nothing
 * after that test's closing paren can invoke the expression.
 */
function isInvokedAfterParens(tokens: TokenList, openIndex: number, testIndex: number): boolean {
	const testClose = matchingCloseParen(tokens, testIndex);
	let depth = 0;
	for (let index = openIndex; index < tokens.length; index += 1) {
		const token = tokens[index];
		if (token === undefined) return false;
		if (isPunctuation(token, "(") || isPunctuation(token, "[") || isPunctuation(token, "{")) depth += 1;
		else if (isPunctuation(token, ")") || isPunctuation(token, "]") || isPunctuation(token, "}")) {
			depth -= 1;
			if (depth > 0) continue;

			// Enclosing parens may wrap the expression before it is called:
			// `if (((host.http.fetch))())`. The test's own `)` ends the test.
			let next = index + 1;
			while (next < testClose && isPunctuation(tokens[next], ")")) next += 1;
			if (isPunctuation(tokens[next], "(")) return true;

			return isPunctuation(tokens[next], "?") && isPunctuation(tokens[next + 1], ".") && isPunctuation(tokens[next + 2], "(");
		}
	}

	return false;
}

/** The `)` matching the `(` at `openIndex`; other brackets do not affect paren depth. */
function matchingCloseParen(tokens: TokenList, openIndex: number): number {
	let depth = 0;
	for (let index = openIndex; index < tokens.length; index += 1) {
		if (isPunctuation(tokens[index], "(")) depth += 1;
		else if (isPunctuation(tokens[index], ")")) {
			depth -= 1;
			if (depth === 0) return index;
		}
	}

	return tokens.length;
}

/**
 * True when the token at `cursor` ends a value reference (argument/element/statement
 * delimiter). `?` is deliberately absent: `host.http.fetch ?? fallback` and a ternary
 * condition only read the reference, and a ternary branch is still delimited by `:`.
 */
function isValueTerminator(token: Token | undefined): boolean {
	return (
		isPunctuation(token, ",") ||
		isPunctuation(token, ")") ||
		isPunctuation(token, "]") ||
		isPunctuation(token, "}") ||
		isPunctuation(token, ";") ||
		isPunctuation(token, ":")
	);
}

/**
 * One `.name` or `["name"]` segment, allowing the `?.` / `!.` separators
 * optional host slots are called through. String-literal bracket notation is
 * the same access as dot notation, so it normalizes to the same segment.
 */
function readHostSegment(tokens: TokenList, cursor: number): { readonly name: string; readonly next: number } | undefined {
	let index = cursor;
	while (isPunctuation(tokens[index], "?") || isPunctuation(tokens[index], "!")) index += 1;
	if (isPunctuation(tokens[index], ".")) {
		// The optional bracket form `?.["name"]` reaches the segment through the dot.
		if (isPunctuation(tokens[index + 1], "[")) {
			const bracketName = tokens[index + 2];
			if (bracketName?.kind !== "string" || !isPunctuation(tokens[index + 3], "]")) return undefined;

			return { name: bracketName.value, next: index + 4 };
		}
		const name = tokens[index + 1];
		if (name?.kind !== "name") return undefined;

		return { name: name.text, next: index + 2 };
	}
	if (isPunctuation(tokens[index], "[")) {
		const name = tokens[index + 1];
		if (name?.kind !== "string" || !isPunctuation(tokens[index + 2], "]")) return undefined;

		return { name: name.value, next: index + 3 };
	}

	return undefined;
}

/** Skips a `<...>` type-argument list after the method name (`host.services.get<T>(...)`); returns the cursor unchanged otherwise. */
function skipTypeArguments(tokens: TokenList, cursor: number): number {
	if (!isPunctuation(tokens[cursor], "<")) return cursor;
	let depth = 0;
	for (let index = cursor; index < tokens.length; index += 1) {
		if (isPunctuation(tokens[index], "=") && isPunctuation(tokens[index + 1], ">")) {
			index += 1;
			continue;
		}
		if (isPunctuation(tokens[index], "<")) depth += 1;
		else if (isPunctuation(tokens[index], ">")) {
			depth -= 1;
			if (depth === 0) return index + 1;
		}
	}

	return tokens.length;
}

/**
 * The literal `access` value of the route object passed to `host.routes.register(`.
 * Only a direct property of that object counts (brace depth 1, so a `route({...})`
 * wrapper qualifies but a handler body or schema never does); a computed or
 * variable access reads as undefined and falls back to the ordinary route grant.
 * A template `${` counts as an opener so its closing `}` balances instead of
 * lowering the depth below the route object.
 */
function routeAccessValue(tokens: TokenList, openIndex: number): string | undefined {
	let braces = 0;
	let parens = 0;
	let brackets = 0;
	for (let index = openIndex + 1; index < tokens.length; index += 1) {
		const token = tokens[index];
		if (token === undefined) continue;
		if (isPunctuation(token, "(")) parens += 1;
		else if (isPunctuation(token, ")")) {
			if (parens === 0) break;
			parens -= 1;
		} else if (isPunctuation(token, "{") || isPunctuation(token, "${")) braces += 1;
		else if (isPunctuation(token, "}")) braces -= 1;
		else if (isPunctuation(token, "[")) brackets += 1;
		else if (isPunctuation(token, "]")) brackets -= 1;
		else if (
			braces === 1 &&
			brackets === 0 &&
			isName(token, "access") &&
			(isPunctuation(tokens[index - 1], "{") || isPunctuation(tokens[index - 1], ",")) &&
			isPunctuation(tokens[index + 1], ":")
		) {
			const value = tokens[index + 2];

			return value?.kind === "string" ? value.value : undefined;
		}
	}

	return undefined;
}

function isMockOrUiHost(file: string): boolean {
	return TEST_FILE_PATTERN.test(file) || file === "ui" || file.startsWith("ui/");
}

function knownHostMethod(namespace: string, method: string): boolean {
	if (!Object.hasOwn(HOST_CAPABILITIES, namespace)) return false;

	return Object.hasOwn(HOST_CAPABILITIES[namespace], method);
}

function checkHostCall(call: HostCall, declared: ReadonlySet<string>, file: string, line: number, add: AddDiagnostic): void {
	if (CAPABILITY_FREE_NAMESPACES.has(call.namespace.split(".")[0] ?? "")) return;

	const name = `host.${call.namespace}.${call.method}`;
	if (!knownHostMethod(call.namespace, call.method)) {
		// UI code and tests use their own `host` objects; unknown methods there
		// are not missing backend capabilities. Known methods are still checked.
		if (!isMockOrUiHost(file))
			add(file, line, "warning", "HOST_METHOD_UNKNOWN", `unknown host method '${name}'; update the checker if this is a supported API`);
		return;
	}
	const mapped = HOST_CAPABILITIES[call.namespace][call.method];

	let capability = mapped;
	if (mapped === "operation") {
		const id = call.operationId;
		const operationCapability = id === undefined ? undefined : OPERATION_CAPABILITIES[id];
		if (operationCapability === undefined) {
			if (!isMockOrUiHost(file))
				add(
					file,
					line,
					"warning",
					"HOST_METHOD_UNKNOWN",
					`unknown operation '${id ?? "undefined"}' for ${name}; update the checker if this is a supported operation`,
				);
			return;
		}
		capability = operationCapability;
	} else if (mapped === "route") {
		// The host grants exactly one of the two route capabilities per registration.
		capability = call.routeAccess === "public" ? "httpPublicRoute" : "httpRoute";
	}
	if (declared.has(capability)) return;

	add(
		file,
		line,
		"error",
		"HOST_CAPABILITY_UNDECLARED",
		`${name} requires capability '${capability}' which is not declared in plugin.json`,
	);
}

export async function sourceFiles(directory: string, root: string): Promise<string[]> {
	const files: string[] = [];
	const entries = await readdir(directory, { withFileTypes: true });
	for (const entry of entries) {
		const path = join(directory, entry.name);
		const relativePath = relative(root, path).split(sep).join("/");
		if (isExcludedPath(relativePath)) continue;
		if (entry.isDirectory()) {
			files.push(...(await sourceFiles(path, root)));
			continue;
		}
		if (entry.isFile() && isSourceFile(entry.name)) files.push(path);
	}

	return files;
}

/** Excludes build output, dependencies and vendored code anywhere in the plugin tree. */
function isExcludedPath(relativePath: string): boolean {
	return relativePath.split("/").some((segment) => EXCLUDED_DIRS.has(segment.toLowerCase()));
}

/**
 * Tooling and tests legitimately use fs/spawn; only runtime plugin code must
 * go through host APIs. `index.ts`, `config.ts`, `src/**` and `ui/**` remain in scope.
 */
export function isRuntimeSource(pluginDir: string, path: string): boolean {
	const parts = relative(pluginDir, path).split(sep).join("/").split("/");
	const directories = parts.slice(0, -1);
	if (directories.some((segment) => TOOLING_DIRS.has(segment.toLowerCase()))) return false;

	return !TEST_FILE_PATTERN.test(parts[parts.length - 1] ?? "");
}

function isSourceFile(name: string): boolean {
	return TS_FILE_PATTERN.test(name) && !name.endsWith(".d.ts") && !MINIFIED_FILE_PATTERN.test(name);
}
