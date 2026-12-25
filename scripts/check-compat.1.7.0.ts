#!/usr/bin/env bun
/**
 * X57 — compatibility gate for every official plugin in plugins/ against SDK 1.7.0.
 *
 * Usage: bun scripts/check-compat.1.7.0.ts
 * Exit:  0 when every official plugin passes, 1 otherwise (stable for CI).
 *
 * For each plugin this checks:
 *   1. plugin.json against the server's manifest v2 rules (apiVersion,
 *      capabilities, permissions, hosts, quotas, CSP, checksum/signature);
 *   2. ui.json against the server's ui/schema rules, when the plugin has one;
 *   3. version agreement (plugin.json / ui.json / package.json), a valid
 *      minServerVersion no newer than 1.7.0, and an SDK range containing 1.7.0;
 *   4. a real build against the linked SDK 1.7.0 dist (bundle + tsc);
 *   5. a load smoke test: import the module and run setup() on PluginTestHost.
 *
 * The rules mirror reelvault/src/plugins/lifecycle/manifest/** (read-only).
 * Enumerations come from the SDK's own exports so the gate cannot drift from
 * the vocabulary the server validates against.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
	isConfigDefinition,
	PLUGIN_CAPABILITY_SET,
	PLUGIN_CSP_DIRECTIVE_SET,
	PLUGIN_DIALOG_SIZES,
	PLUGIN_ISOLATION_MODE_SET,
	PLUGIN_ISOLATION_MODES,
	PLUGIN_SCHEMA_ACTION_TYPES,
	PLUGIN_SCHEMA_FIELD_INPUTS,
	PLUGIN_SLOT_NAMES,
	PLUGIN_TAB_HOST_NAMES,
} from "@reelvault/sdk/plugin";

const ROOT = resolve(import.meta.dir, "..");
const PLUGINS_DIR = join(ROOT, "plugins");
const TARGET_SDK = "1.7.0";
const TARGET_SERVER = "1.7.0";

const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const CUSTOM_ELEMENT_PATTERN = /^[a-z][a-z0-9._]*-[a-z0-9._-]*$/;
const PAGE_PATH_PATTERN = /^[A-Za-z0-9._-]+$/;
const HOST_NAME_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;
const CSP_SOURCE_PATTERN = /^https?:\/\/(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::\d{1,5})?$/i;
const CHECKSUM_PATTERN = /^sha256-[a-f0-9]{64}$/;
const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{32,512}$/;
const URL_SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:/i;

const QUOTA_MAX: Readonly<Record<string, number>> = {
	storageBytes: 1024 * 1024 * 1024,
	httpRequestsPerMinute: 10_000,
	cpuMsPerCall: 300_000,
	memoryBytes: 512 * 1024 * 1024,
};

const DIALOG_SIZES: ReadonlySet<string> = new Set<string>(PLUGIN_DIALOG_SIZES);
const SLOT_NAMES: ReadonlySet<string> = new Set<string>(PLUGIN_SLOT_NAMES);
const TAB_HOSTS: ReadonlySet<string> = new Set<string>(PLUGIN_TAB_HOST_NAMES);
const SCHEMA_FIELD_INPUTS: ReadonlySet<string> = new Set<string>(PLUGIN_SCHEMA_FIELD_INPUTS);
const SCHEMA_ACTION_TYPES: ReadonlySet<string> = new Set<string>(PLUGIN_SCHEMA_ACTION_TYPES);

type Problems = string[];
type Status = "PASS" | "FAIL" | "—";

interface CheckResult {
	readonly name: string;
	readonly status: Status;
	readonly problems: Problems;
}

interface PluginResult {
	readonly id: string;
	readonly checks: CheckResult[];
	readonly pass: boolean;
}

function add(problems: Problems, message: string): void {
	problems.push(message);
}

function display(value: unknown): string {
	if (typeof value === "string") return value;
	if (value === undefined) return "undefined";
	return JSON.stringify(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSetup(value: unknown): value is (host: unknown) => void | Promise<void> {
	return typeof value === "function";
}

function readJson(path: string, problems: Problems, label: string, required = true): Record<string, unknown> | undefined {
	if (!existsSync(path)) {
		if (required) add(problems, `${label} is missing`);
		return undefined;
	}

	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!isRecord(parsed)) {
			add(problems, `${label} must be a JSON object`);
			return undefined;
		}

		return parsed;
	} catch (error) {
		add(problems, `${label} is not valid JSON: ${display(error)}`);
		return undefined;
	}
}

function requireString(value: unknown, field: string, problems: Problems): string | undefined {
	if (typeof value !== "string" || value.length === 0) {
		add(problems, `${field} must be a non-empty string`);
		return undefined;
	}

	return value;
}

function isSemver(value: string): boolean {
	if (!SEMVER_PATTERN.test(value)) return false;
	try {
		Bun.semver.order(value, TARGET_SERVER);
		return true;
	} catch {
		return false;
	}
}

function satisfiesTarget(range: string): boolean {
	try {
		return Bun.semver.satisfies(TARGET_SDK, range);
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

function isSafeHref(value: string): boolean {
	if (value.length === 0 || hasControlCharacters(value) || value.trim() !== value || value.startsWith("//") || value.includes("\\")) {
		return false;
	}
	if (value.startsWith("/")) return true;
	try {
		const url = new URL(value);
		return url.protocol === "http:" || url.protocol === "https:";
	} catch {
		return false;
	}
}

function isSafeSubPath(value: string): boolean {
	const withoutLeading = value.startsWith("/") ? value.slice(1) : value;
	return !(
		withoutLeading.startsWith("/") ||
		withoutLeading.includes("..") ||
		value.includes("\\") ||
		value.includes("?") ||
		value.includes("#") ||
		URL_SCHEME_PREFIX.test(value)
	);
}

function isRelativeEntry(value: string): boolean {
	return !isAbsolute(value) && value.startsWith("./");
}

function validateHosts(value: unknown, problems: Problems): void {
	if (value === undefined) return;
	if (!Array.isArray(value) || value.length > 50) {
		add(problems, "hosts must be an array of at most 50 entries");
		return;
	}

	for (const entry of value) {
		if (typeof entry !== "string" || entry.length === 0 || entry.length > 253 || entry.startsWith("//") || entry.includes("*")) {
			add(problems, `host '${display(entry)}' is not a plain http(s) host`);
			continue;
		}
		try {
			const url = new URL(entry.includes("://") ? entry : `https://${entry}`);
			if (
				(url.protocol !== "http:" && url.protocol !== "https:") ||
				url.pathname !== "/" ||
				url.search ||
				url.hash ||
				url.username ||
				url.password ||
				!HOST_NAME_PATTERN.test(url.hostname)
			) {
				add(problems, `host '${entry}' is not a plain http(s) host`);
			}
		} catch {
			add(problems, `host '${entry}' is not a plain http(s) host`);
		}
	}
}

function validatePermissions(value: unknown, problems: Problems): void {
	if (value === undefined) return;
	if (!Array.isArray(value) || value.length > 32) {
		add(problems, "permissions must be an array of at most 32 entries");
		return;
	}

	const seen = new Set<string>();
	for (const entry of value) {
		if (!isRecord(entry)) {
			add(problems, "each permission must be an object");
			continue;
		}
		const name = entry.name;
		if (typeof name !== "string" || !PLUGIN_CAPABILITY_SET.has(name)) {
			add(problems, `permission '${display(name)}' is not a supported capability`);
		} else if (seen.has(name)) {
			add(problems, `permission '${name}' is repeated`);
		}
		if (typeof entry.reason !== "string" || entry.reason.length === 0) add(problems, `permission '${display(name)}' needs a reason`);
		if (typeof name === "string") seen.add(name);
	}
}

function validateQuotas(value: unknown, problems: Problems): void {
	if (value === undefined) return;
	if (!isRecord(value)) {
		add(problems, "quotas must be an object");
		return;
	}

	for (const [name, max] of Object.entries(QUOTA_MAX)) {
		const quota = value[name];
		if (quota === undefined) continue;
		if (typeof quota !== "number" || !Number.isFinite(quota) || quota <= 0 || quota > max) {
			add(problems, `quota '${name}' must be between 1 and ${max}`);
		}
	}
}

function validateCsp(value: unknown, problems: Problems): void {
	if (!isRecord(value)) {
		add(problems, "csp must be an object");
		return;
	}

	let total = 0;
	for (const [directive, sources] of Object.entries(value)) {
		if (!PLUGIN_CSP_DIRECTIVE_SET.has(directive)) {
			add(problems, `csp has unsupported directive '${directive}'`);
			continue;
		}
		if (!Array.isArray(sources) || sources.length === 0) {
			add(problems, `csp.${directive} must be a non-empty array`);
			continue;
		}
		for (const source of sources) {
			if (typeof source !== "string" || !CSP_SOURCE_PATTERN.test(source))
				add(problems, `csp.${directive} has invalid source '${display(source)}'`);
		}
		total += sources.length;
	}
	if (total > 50) add(problems, "csp declares more than 50 sources");
}

function validateCapabilities(value: unknown, problems: Problems): void {
	if (!Array.isArray(value) || value.length === 0) {
		add(problems, "capabilities must be a non-empty array");
		return;
	}
	if (new Set(value).size !== value.length) add(problems, "capabilities must not repeat");
	for (const capability of value) {
		if (typeof capability !== "string" || !PLUGIN_CAPABILITY_SET.has(capability)) {
			add(problems, `capability '${display(capability)}' is not supported`);
		}
	}
}

/** Server manifest v2 fields. Omitted fields keep their v1 meaning. */
function validateV2Fields(value: Record<string, unknown>, problems: Problems): void {
	if (value.apiVersion !== undefined && value.apiVersion !== 1 && value.apiVersion !== 2) add(problems, "apiVersion must be 1 or 2");
	if (value.isolation !== undefined && (typeof value.isolation !== "string" || !PLUGIN_ISOLATION_MODE_SET.has(value.isolation))) {
		add(problems, `isolation must be one of ${PLUGIN_ISOLATION_MODES.join(", ")}`);
	}
	validatePermissions(value.permissions, problems);
	validateHosts(value.hosts, problems);
	validateQuotas(value.quotas, problems);
	if (value.csp !== undefined) validateCsp(value.csp, problems);
	if (value.checksum !== undefined && (typeof value.checksum !== "string" || !CHECKSUM_PATTERN.test(value.checksum))) {
		add(problems, "checksum has an invalid format");
	}
	if (value.signature !== undefined && (typeof value.signature !== "string" || !SIGNATURE_PATTERN.test(value.signature))) {
		add(problems, "signature has an invalid format");
	}
}

function validatePluginManifest(value: Record<string, unknown> | undefined, problems: Problems): void {
	if (!value) return;

	const id = requireString(value.id, "id", problems);
	if (id !== undefined && !IDENTIFIER_PATTERN.test(id)) add(problems, "id has unsupported characters");
	requireString(value.name, "name", problems);
	requireString(value.version, "version", problems);
	const entry = requireString(value.entry, "entry", problems);
	if (entry !== undefined && !isRelativeEntry(entry)) add(problems, "entry must be a relative path starting with './'");

	validateCapabilities(value.capabilities, problems);

	if (value.description !== undefined) requireString(value.description, "description", problems);
	if (value.homepage !== undefined) {
		const homepage = requireString(value.homepage, "homepage", problems);
		if (homepage !== undefined && !isSafeHref(homepage)) add(problems, "homepage must be a site-relative path or an http(s) URL");
	}
	if (value.license !== undefined) requireString(value.license, "license", problems);
	if (value.minServerVersion !== undefined) {
		const min = requireString(value.minServerVersion, "minServerVersion", problems);
		if (min !== undefined && !isSemver(min)) add(problems, "minServerVersion must be a semantic version");
	}

	validateV2Fields(value, problems);
}

function collectSurfaceIds(value: unknown, field: string, problems: Problems): Set<string> {
	const ids = new Set<string>();
	if (value === undefined) return ids;
	if (!Array.isArray(value)) {
		add(problems, `ui.${field} must be an array`);
		return ids;
	}

	for (const entry of value) {
		if (!isRecord(entry)) {
			add(problems, `ui.${field} entries must be objects`);
			continue;
		}
		const id = requireString(entry.id, `ui.${field}[].id`, problems);
		if (id === undefined) continue;
		if (ids.has(id)) add(problems, `ui.${field} repeats id '${id}'`);
		ids.add(id);
	}

	return ids;
}

function validateLocalizedText(value: unknown, field: string, problems: Problems): void {
	if (typeof value === "string" && value.length > 0) return;
	if (isRecord(value) && Object.keys(value).length > 0 && Object.values(value).every((item) => typeof item === "string" && item.length > 0))
		return;
	add(problems, `${field} must be a non-empty string or a locale map`);
}

function validateSchemaNode(node: unknown, field: string, problems: Problems, depth: number): void {
	if (depth > 32) {
		add(problems, `${field} exceeds the maximum nesting depth`);
		return;
	}
	if (!isRecord(node) || typeof node.type !== "string") {
		add(problems, `${field} has an invalid node`);
		return;
	}

	switch (node.type) {
		case "field":
			if (typeof node.input !== "string" || !SCHEMA_FIELD_INPUTS.has(node.input)) {
				add(problems, `${field} has an unsupported field input '${display(node.input)}'`);
			}
			return;
		case "button":
			validateSchemaAction(node.action, `${field}.action`, problems);
			return;
		case "tabs":
			if (!Array.isArray(node.tabs)) add(problems, `${field}.tabs must be an array`);
			return;
		default:
			return;
	}
}

function validateSchemaAction(action: unknown, field: string, problems: Problems): void {
	if (!isRecord(action) || typeof action.type !== "string" || !SCHEMA_ACTION_TYPES.has(action.type)) {
		add(problems, `${field} must declare a supported action type`);
	}
}

function validateInlineSchema(value: unknown, field: string, problems: Problems): void {
	if (!isRecord(value)) {
		add(problems, `${field} must be an object`);
		return;
	}
	if (value.body === undefined) return;
	if (!Array.isArray(value.body)) {
		add(problems, `${field}.body must be an array`);
		return;
	}
	for (const node of value.body) validateSchemaNode(node, `${field}.body`, problems, 0);
}

function validateSurface(surface: unknown, field: string, problems: Problems): void {
	if (!isRecord(surface)) {
		add(problems, `${field} must be an object`);
		return;
	}
	const variants = [surface.tag !== undefined, surface.schema !== undefined, surface.schemaRef !== undefined].filter(Boolean).length;
	if (variants !== 1) {
		add(problems, `${field} must declare exactly one of tag, schema or schemaRef`);
		return;
	}
	if (surface.tag !== undefined && (typeof surface.tag !== "string" || !CUSTOM_ELEMENT_PATTERN.test(surface.tag))) {
		add(problems, `${field}.tag must be a lowercase hyphenated custom element name`);
	}
	if (surface.schemaRef !== undefined) {
		const ref = requireString(surface.schemaRef, `${field}.schemaRef`, problems);
		if (ref !== undefined && !isRelativeEntry(ref)) add(problems, `${field}.schemaRef must start with './'`);
	}
	if (surface.schema !== undefined) validateInlineSchema(surface.schema, `${field}.schema`, problems);
}

function validateUiPages(value: unknown, problems: Problems): Set<string> {
	const ids = collectSurfaceIds(value, "pages", problems);
	if (!Array.isArray(value)) return ids;

	for (const page of value) {
		if (!isRecord(page)) continue;
		const id = display(page.id ?? "?");
		if (typeof page.path !== "string" || !PAGE_PATH_PATTERN.test(page.path)) add(problems, `ui.pages.${id}.path is invalid`);
		validateLocalizedText(page.name, `ui.pages.${id}.name`, problems);
		if (page.icon !== undefined) requireString(page.icon, `ui.pages.${id}.icon`, problems);
		validateSurface(page, `ui.pages.${id}`, problems);
		if (page.nav !== undefined && page.nav !== false && page.nav !== "user" && page.nav !== "admin")
			add(problems, `ui.pages.${id}.nav is invalid`);
		if (page.adminOnly !== undefined && typeof page.adminOnly !== "boolean") add(problems, `ui.pages.${id}.adminOnly must be a boolean`);
		if (page.priority !== undefined && typeof page.priority !== "number") add(problems, `ui.pages.${id}.priority must be a number`);
	}

	return ids;
}

function validateUiDialogs(value: unknown, problems: Problems): void {
	if (!Array.isArray(value)) return;

	for (const dialog of value) {
		if (!isRecord(dialog)) continue;
		const id = display(dialog.id ?? "?");
		validateLocalizedText(dialog.title, `ui.dialogs.${id}.title`, problems);
		if (dialog.icon !== undefined) requireString(dialog.icon, `ui.dialogs.${id}.icon`, problems);
		if (dialog.size !== undefined && (typeof dialog.size !== "string" || !DIALOG_SIZES.has(dialog.size))) {
			add(problems, `ui.dialogs.${id}.size is unsupported`);
		}
		validateSurface(dialog, `ui.dialogs.${id}`, problems);
		if (dialog.adminOnly !== undefined && typeof dialog.adminOnly !== "boolean")
			add(problems, `ui.dialogs.${id}.adminOnly must be a boolean`);
	}
}

function validateUiTabs(value: unknown, pageIds: ReadonlySet<string>, problems: Problems): void {
	if (value === undefined) return;
	if (!isRecord(value)) {
		add(problems, "ui.tabs must be an object");
		return;
	}

	for (const [host, contributions] of Object.entries(value)) {
		if (!TAB_HOSTS.has(host)) {
			add(problems, `ui.tabs has unsupported host '${host}'`);
			continue;
		}
		if (!Array.isArray(contributions)) {
			add(problems, `ui.tabs.${host} must be an array`);
			continue;
		}
		for (const tab of contributions) {
			if (!isRecord(tab)) {
				add(problems, `ui.tabs.${host} entries must be objects`);
				continue;
			}
			requireString(tab.id, `ui.tabs.${host}[].id`, problems);
			validateLocalizedText(tab.label, `ui.tabs.${host}.${display(tab.id)}.label`, problems);
			const page = requireString(tab.page, `ui.tabs.${host}.${display(tab.id)}.page`, problems);
			if (page !== undefined && !pageIds.has(page)) add(problems, `ui.tabs.${host} references unknown page '${page}'`);
		}
	}
}

function validateSlotAction(
	action: unknown,
	field: string,
	pageIds: ReadonlySet<string>,
	dialogIds: ReadonlySet<string>,
	problems: Problems,
): void {
	if (!isRecord(action) || typeof action.type !== "string") {
		add(problems, `${field} must declare a type`);
		return;
	}
	if (action.type === "page") {
		const page = requireString(action.page, `${field}.page`, problems);
		if (page !== undefined && !pageIds.has(page)) add(problems, `${field} references unknown page '${page}'`);
		return;
	}
	if (action.type === "dialog") {
		const dialog = requireString(action.dialog, `${field}.dialog`, problems);
		if (dialog !== undefined && !dialogIds.has(dialog)) add(problems, `${field} references unknown dialog '${dialog}'`);
		return;
	}
	if (action.type === "navigate" || action.type === "external") {
		const href = requireString(action.href, `${field}.href`, problems);
		if (href !== undefined && !isSafeHref(href)) add(problems, `${field}.href must be a site-relative path or an http(s) URL`);
		return;
	}
	add(problems, `${field} has unsupported type '${action.type}'`);
}

function validateUiSlots(value: unknown, pageIds: ReadonlySet<string>, dialogIds: ReadonlySet<string>, problems: Problems): void {
	if (value === undefined) return;
	if (!isRecord(value)) {
		add(problems, "ui.slots must be an object");
		return;
	}

	for (const [slot, contributions] of Object.entries(value)) {
		if (!SLOT_NAMES.has(slot)) {
			add(problems, `ui.slots has unsupported slot '${slot}'`);
			continue;
		}
		if (!Array.isArray(contributions)) {
			add(problems, `ui.slots.${slot} must be an array`);
			continue;
		}
		for (const contribution of contributions) {
			if (!isRecord(contribution)) {
				add(problems, `ui.slots.${slot} entries must be objects`);
				continue;
			}
			validateLocalizedText(contribution.label, `ui.slots.${slot}.label`, problems);
			const hasAction = contribution.action !== undefined;
			const hasElement = contribution.element !== undefined;
			if (hasAction === hasElement) {
				add(problems, `ui.slots.${slot} entry must declare exactly one of action or element`);
				continue;
			}
			if (hasAction) validateSlotAction(contribution.action, `ui.slots.${slot}.action`, pageIds, dialogIds, problems);
			else validateSurface(contribution.element, `ui.slots.${slot}.element`, problems);
		}
	}
}

function usesTag(value: Record<string, unknown>): boolean {
	const pages = Array.isArray(value.pages) ? value.pages : [];
	if (pages.some((page) => isRecord(page) && page.tag !== undefined)) return true;
	const dialogs = Array.isArray(value.dialogs) ? value.dialogs : [];
	if (dialogs.some((dialog) => isRecord(dialog) && dialog.tag !== undefined)) return true;
	const slots = isRecord(value.slots) ? value.slots : {};
	return Object.values(slots).some(
		(contributions) =>
			Array.isArray(contributions) &&
			contributions.some((entry) => isRecord(entry) && isRecord(entry.element) && entry.element.tag !== undefined),
	);
}

function validateUiManifest(value: Record<string, unknown> | undefined, problems: Problems): void {
	if (!value) return;

	requireString(value.name, "ui.name", problems);
	requireString(value.version, "ui.version", problems);
	if (value.defaultLocale !== undefined) requireString(value.defaultLocale, "ui.defaultLocale", problems);

	const dialogIds = collectSurfaceIds(value.dialogs, "dialogs", problems);
	const pageIds = validateUiPages(value.pages, problems);
	validateUiDialogs(value.dialogs, problems);
	validateUiTabs(value.tabs, pageIds, problems);
	validateUiSlots(value.slots, pageIds, dialogIds, problems);

	if (value.playbackPreRoll !== undefined) {
		if (
			!isRecord(value.playbackPreRoll) ||
			typeof value.playbackPreRoll.endpoint !== "string" ||
			!isSafeSubPath(value.playbackPreRoll.endpoint)
		) {
			add(problems, "ui.playbackPreRoll.endpoint must be a relative plugin path");
		}
	}
	if (value.searchProvider !== undefined) {
		if (!isRecord(value.searchProvider)) {
			add(problems, "ui.searchProvider must be an object");
		} else {
			if (typeof value.searchProvider.endpoint !== "string" || !isSafeSubPath(value.searchProvider.endpoint)) {
				add(problems, "ui.searchProvider.endpoint must be a relative plugin path");
			}
			if (
				value.searchProvider.requestEndpoint !== undefined &&
				(typeof value.searchProvider.requestEndpoint !== "string" || !isSafeSubPath(value.searchProvider.requestEndpoint))
			) {
				add(problems, "ui.searchProvider.requestEndpoint must be a relative plugin path");
			}
			if (value.searchProvider.itemPage !== undefined) {
				const page = requireString(value.searchProvider.itemPage, "ui.searchProvider.itemPage", problems);
				if (page !== undefined && !pageIds.has(page)) add(problems, `ui.searchProvider references unknown page '${page}'`);
			}
		}
	}

	if (value.entry !== undefined || usesTag(value)) {
		const entry = requireString(value.entry, "ui.entry", problems);
		if (entry !== undefined && !isRelativeEntry(entry)) add(problems, "ui.entry must be a relative path starting with './'");
	}
}

function validateVersions(
	plugin: Record<string, unknown> | undefined,
	ui: Record<string, unknown> | undefined,
	pkg: Record<string, unknown> | undefined,
	problems: Problems,
): void {
	if (!(plugin && pkg)) return;

	const pluginVersion = requireString(plugin.version, "plugin.json version", problems);
	const packageVersion = requireString(pkg.version, "package.json version", problems);
	if (ui) {
		const uiVersion = requireString(ui.version, "ui.json version", problems);
		if (pluginVersion !== undefined && uiVersion !== undefined && pluginVersion !== uiVersion) {
			add(problems, `ui.json version ${uiVersion} does not match plugin.json ${pluginVersion}`);
		}
	}
	if (pluginVersion !== undefined && packageVersion !== undefined && pluginVersion !== packageVersion) {
		add(problems, `package.json version ${packageVersion} does not match plugin.json ${pluginVersion}`);
	}

	if (plugin.minServerVersion !== undefined) {
		const min = requireString(plugin.minServerVersion, "minServerVersion", problems);
		if (min !== undefined) {
			if (!isSemver(min)) add(problems, "minServerVersion must be a semantic version");
			else if (Bun.semver.order(min, TARGET_SERVER) > 0) add(problems, `minServerVersion ${min} is newer than ${TARGET_SERVER}`);
		}
	}

	const dependencies = isRecord(pkg.dependencies) ? pkg.dependencies : {};
	const devDependencies = isRecord(pkg.devDependencies) ? pkg.devDependencies : {};
	const range = dependencies["@reelvault/sdk"] ?? devDependencies["@reelvault/sdk"];
	if (typeof range !== "string" || !satisfiesTarget(range)) {
		add(problems, `SDK range '${display(range)}' does not include ${TARGET_SDK}`);
	}
}

function bundleProblems(dir: string): Problems {
	const problems: Problems = [];
	const output = mkdtempSync(join(tmpdir(), "rv-compat-"));
	try {
		const bundle = spawnSync(
			"bun",
			["build", join(dir, "index.ts"), "--outdir", join(output, "out"), "--target", "bun", "--external", "@reelvault/sdk"],
			{
				cwd: ROOT,
				encoding: "utf8",
			},
		);
		if (bundle.status !== 0) add(problems, `bun build failed: ${(bundle.stderr || bundle.stdout).trim().slice(0, 300)}`);
	} finally {
		rmSync(output, { recursive: true, force: true });
	}

	return problems;
}

function typeProblems(dir: string): Problems {
	const problems: Problems = [];
	const tsconfig = join(dir, "tsconfig.json");
	if (!existsSync(tsconfig)) {
		add(problems, "plugin is missing tsconfig.json");
		return problems;
	}
	const types = spawnSync(join(ROOT, "node_modules", ".bin", "tsc"), ["--noEmit", "-p", tsconfig], { cwd: ROOT, encoding: "utf8" });
	if (types.status !== 0) add(problems, `tsc failed: ${(types.stdout || types.stderr).trim().slice(0, 300)}`);

	return problems;
}

async function smokeProblems(dir: string): Promise<Problems> {
	const problems: Problems = [];
	try {
		const url = `${pathToFileURL(join(dir, "index.ts")).href}?compat=${Date.now()}`;
		const module: unknown = await import(url);
		const plugin = isRecord(module) ? module.default : undefined;
		if (!isRecord(plugin) || typeof plugin.setup !== "function") {
			add(problems, "module default export is not a plugin with setup()");
			return problems;
		}

		const { createPluginTestHost } = await import("@reelvault/sdk/testing");
		// Mirror production load: parse the plugin's declared defaults leniently.
		const config = isConfigDefinition(plugin.config) ? plugin.config.parse({}, { lenient: true }) : {};
		const host = createPluginTestHost({ config });
		if (!isSetup(plugin.setup)) {
			add(problems, "module default export is not a plugin with setup()");
			return problems;
		}
		await plugin.setup(host);
	} catch (error) {
		const message = error instanceof Error ? error.message : display(error);
		add(problems, `load/setup failed: ${message.slice(0, 300)}`);
	}

	return problems;
}

async function checkPlugin(name: string): Promise<PluginResult> {
	const dir = join(PLUGINS_DIR, name);

	const manifestProblems: Problems = [];
	const pluginJson = readJson(join(dir, "plugin.json"), manifestProblems, "plugin.json");
	validatePluginManifest(pluginJson, manifestProblems);

	const uiProblems: Problems = [];
	const uiJson = readJson(join(dir, "ui.json"), uiProblems, "ui.json", false);
	if (uiJson) validateUiManifest(uiJson, uiProblems);

	const versionProblems: Problems = [];
	const pkgJson = readJson(join(dir, "package.json"), versionProblems, "package.json");
	validateVersions(pluginJson, uiJson, pkgJson, versionProblems);

	const bundle = bundleProblems(dir);
	const types = typeProblems(dir);
	const smoke = await smokeProblems(dir);

	let uiStatus: Status = "—";
	if (uiJson !== undefined) uiStatus = uiProblems.length === 0 ? "PASS" : "FAIL";

	const checks: CheckResult[] = [
		{ name: "manifest", status: manifestProblems.length === 0 ? "PASS" : "FAIL", problems: manifestProblems },
		{ name: "ui", status: uiStatus, problems: uiProblems },
		{ name: "versions", status: versionProblems.length === 0 ? "PASS" : "FAIL", problems: versionProblems },
		{ name: "build", status: bundle.length === 0 ? "PASS" : "FAIL", problems: bundle },
		{ name: "types", status: types.length === 0 ? "PASS" : "FAIL", problems: types },
		{ name: "smoke", status: smoke.length === 0 ? "PASS" : "FAIL", problems: smoke },
	];

	return { id: display(pluginJson?.id ?? name), checks, pass: checks.every((check) => check.status !== "FAIL") };
}

function officialPluginDirectories(): string[] {
	return readdirSync(PLUGINS_DIR, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name)
		.toSorted();
}

const names = officialPluginDirectories();
let catalogEntryCount = 0;

function preflight(): Problems {
	const problems: Problems = [];
	const sdkPath = Bun.resolveSync("@reelvault/sdk/package.json", ROOT);
	const sdkPackage: unknown = JSON.parse(readFileSync(sdkPath, "utf8"));
	const version = isRecord(sdkPackage) ? sdkPackage.version : undefined;
	if (version !== TARGET_SDK) add(problems, `linked SDK is ${display(version)}, expected ${TARGET_SDK}`);

	const expectedIds = new Map<string, string>();
	for (const name of names) {
		const manifestProblems: Problems = [];
		const manifest = readJson(join(PLUGINS_DIR, name, "plugin.json"), manifestProblems, "plugin.json");
		if (!manifest || typeof manifest.id !== "string" || manifest.id.length === 0) {
			add(problems, `${name}: plugin.json does not declare an id for the catalog check`);
			continue;
		}
		expectedIds.set(manifest.id, name);
	}

	const catalog = readJson(join(ROOT, "dist", "reelvault-catalog.json"), problems, "dist/reelvault-catalog.json");
	if (!catalog) return problems;

	if (!Array.isArray(catalog.plugins)) {
		add(problems, "catalog plugins must be an array");
		return problems;
	}
	catalogEntryCount = catalog.plugins.length;

	const catalogIds = new Set<string>();
	for (const entry of catalog.plugins) {
		if (!isRecord(entry)) {
			add(problems, "catalog has a non-object plugin entry");
			continue;
		}
		const id = display(entry.id ?? "?");
		if (typeof entry.id === "string") {
			if (catalogIds.has(entry.id)) add(problems, `${id}: catalog lists the plugin more than once`);
			catalogIds.add(entry.id);
		} else add(problems, `${id}: catalog entry is missing a string id`);
		const entryVersion = display(entry.version ?? "?");
		const zip = join(ROOT, "dist", "plugins", id, `${id}-${entryVersion}.zip`);
		if (!existsSync(zip)) {
			add(problems, `${id}: packaged zip is missing`);
			continue;
		}
		const checksum = `sha256-${createHash("sha256").update(readFileSync(zip)).digest("hex")}`;
		if (entry.checksum !== checksum) add(problems, `${id}: catalog checksum does not match ${zip}`);
	}

	for (const id of catalogIds) {
		if (!expectedIds.has(id)) add(problems, `catalog lists '${id}' but no plugins/*/plugin.json declares that id`);
	}
	// A plugin directory missing from the committed catalog (e.g. seasonal-events,
	// packaged later as a release step) is reported by check-catalog-freshness as a
	// warning; this PR gate still builds and smoke-tests every plugin directory.

	return problems;
}

const preflightProblems = preflight();
console.log(`X57 compatibility gate — SDK ${TARGET_SDK}, server ${TARGET_SERVER}`);
if (preflightProblems.length > 0) {
	console.log("Preflight: FAIL");
	for (const problem of preflightProblems) console.log(`  - ${problem}`);
	process.exit(1);
}
console.log(`Preflight: PASS (SDK ${TARGET_SDK}, ${names.length} plugins, ${catalogEntryCount} catalog entries)`);

const results: PluginResult[] = [];
for (const name of names) results.push(await checkPlugin(name));

const header = ["plugin".padEnd(38), "manifest", "ui", "versions", "build", "types", "smoke", "result"].join("  ");
console.log(`\n${header}`);
console.log("-".repeat(header.length));
for (const result of results) {
	const byName = new Map(result.checks.map((check) => [check.name, check] as const));
	const cell = (name: string): string => (byName.get(name)?.status ?? "—").padEnd(name.length);
	console.log(
		[
			result.id.padEnd(38),
			cell("manifest"),
			cell("ui"),
			cell("versions"),
			cell("build"),
			cell("types"),
			cell("smoke"),
			result.pass ? "PASS" : "FAIL",
		].join("  "),
	);
}

const failures = results.filter((result) => !result.pass);
if (failures.length > 0) {
	console.log("\nFailures:");
	for (const result of failures) {
		for (const check of result.checks) {
			for (const problem of check.problems) console.log(`  ${result.id} [${check.name}] ${problem}`);
		}
	}
}

const passed = results.length - failures.length;
console.log(`\n${passed}/${results.length} plugins PASS`);
process.exit(failures.length === 0 && results.length === names.length ? 0 : 1);
