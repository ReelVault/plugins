/** Manifest v1/v2 checks. Codes and messages are stable output, not internal details.
 *
 * The rule grammar comes from the SDK's pure `validateManifestDocument`
 * (single source shared with the server's field order); this module only maps
 * its stable rule ids to checker diagnostic codes/messages, and adds the
 * author-only stricter checks the server does not enforce (semantic plugin
 * version, HTTP method vocabulary, no `..` entry segments, duplicate
 * contributed services), plus the route path grammar and shape conflicts the
 * SDK manifest rules only check weakly (non-empty, leading `/`).
 */
import {
	type ManifestIssue,
	parsePluginRoutePath,
	PLUGIN_HTTP_METHODS,
	PLUGIN_ID_PATTERN,
	PLUGIN_MANIFEST_MAX_ID_LENGTH,
	PLUGIN_OPERATION_PHASE_LIST,
	PLUGIN_PROVIDER_KINDS,
	type PluginRoutePathSegment,
	pluginRouteSegmentsConflict,
	validateManifestDocument,
} from "@reelvault/sdk/plugin";

import {
	type AddDiagnostic,
	display,
	isArray,
	isRecord,
	isRelativeEntry,
	isSemver,
	type JsonDocument,
	jsonLine,
	nonEmptyString,
	stringList,
} from "./common";

const PLUGIN_HTTP_METHOD_SET: ReadonlySet<string> = new Set(PLUGIN_HTTP_METHODS);
const FIELD_ROOT_PATTERN = /[.[]/;
const INDEX_PATTERN = /\[(\d+)\]/g;
const INDEX_SUFFIX_PATTERN = /\[\d+\]$/;

const KNOWN_FIELDS: ReadonlySet<string> = new Set([
	"id",
	"name",
	"version",
	"entry",
	"capabilities",
	"description",
	"homepage",
	"license",
	"minServerVersion",
	"csp",
	"apiVersion",
	"isolation",
	"permissions",
	"contributes",
	"dependencies",
	"conflictsWith",
	"provides",
	"requires",
	"hosts",
	"quotas",
	"checksum",
	"signature",
]);

export interface ManifestSnapshot {
	readonly id: string | undefined;
	readonly name: string | undefined;
	readonly version: string | undefined;
	readonly capabilities: readonly string[];
	readonly minServerVersion: string | undefined;
	readonly apiVersion: 1 | 2;
}

interface Context {
	readonly doc: JsonDocument;
	readonly value: Record<string, unknown>;
	readonly add: AddDiagnostic;
	readonly line: (field: string) => number;
	/** Fields whose raw value is not a string list: reported once at list level (legacy shape), SDK per-entry issues suppressed. */
	readonly plainListInvalid: ReadonlySet<string>;
	readonly conflictsListInvalid: boolean;
	readonly hostsListInvalid: boolean;
	readonly providerKindsReported: Set<string>;
}

export function checkManifest(doc: JsonDocument, add: AddDiagnostic): ManifestSnapshot {
	const m = doc.value;
	const contributes = isRecord(m.contributes) ? m.contributes : undefined;
	const plainListInvalid = new Set<string>();
	for (const field of ["events", "jobs"] as const) {
		const raw = contributes?.[field];
		if (raw !== undefined && !stringList(raw)) plainListInvalid.add(`contributes.${field}`);
	}
	const conflictsListInvalid = m.conflictsWith !== undefined && !stringList(m.conflictsWith);
	const hostsListInvalid = m.hosts !== undefined && !stringList(m.hosts);
	const ctx: Context = {
		doc,
		value: m,
		add,
		line: (field) => jsonLine(doc.text, [field]),
		plainListInvalid,
		conflictsListInvalid,
		hostsListInvalid,
		providerKindsReported: new Set(),
	};

	// List-level reports for fields the checker has always reported once
	// rather than per entry; the matching SDK issues are suppressed below.
	for (const field of plainListInvalid) contributionError(`${field} must be an array of non-empty strings`, field, ctx);
	if (conflictsListInvalid)
		add(
			"plugin.json",
			ctx.line("conflictsWith"),
			"error",
			"MANIFEST_DEPENDENCY_INVALID",
			"manifest conflictsWith must be an array of plugin ids",
		);
	if (hostsListInvalid)
		add("plugin.json", ctx.line("hosts"), "error", "MANIFEST_HOSTS_INVALID", "manifest hosts must be an array of non-empty strings");

	for (const issue of validateManifestDocument(m)) {
		if (isSuppressed(issue, ctx)) continue;
		mapIssue(issue, ctx);
	}
	checkStricterAuthorRules(m, contributes, ctx);

	for (const field of Object.keys(m)) {
		if (KNOWN_FIELDS.has(field)) continue;
		add(
			"plugin.json",
			ctx.line(field),
			"warning",
			"UNKNOWN_MANIFEST_FIELD",
			`unknown top-level field '${field}' is allowed but not validated`,
		);
	}

	return {
		id: nonEmptyString(m.id) ? m.id : undefined,
		name: nonEmptyString(m.name) ? m.name : undefined,
		version: nonEmptyString(m.version) ? m.version : undefined,
		capabilities: stringList(m.capabilities) ?? [],
		minServerVersion: nonEmptyString(m.minServerVersion) ? m.minServerVersion : undefined,
		apiVersion: m.apiVersion === 2 ? 2 : 1,
	};
}

function isSuppressed(issue: ManifestIssue, ctx: Context): boolean {
	const { rule, path } = issue;
	if (ctx.conflictsListInvalid && (rule.startsWith("manifest.conflict") || rule === "manifest.dependency_conflict_overlap")) return true;
	if (
		ctx.hostsListInvalid &&
		(rule === "manifest.hosts_invalid" ||
			rule === "manifest.hosts_too_many" ||
			rule === "manifest.host_invalid" ||
			rule === "manifest.host_wildcard_unsupported")
	)
		return true;
	for (const field of ctx.plainListInvalid) {
		if (path === field || path.startsWith(`${field}[`))
			return (
				rule === "manifest.contribution_list_invalid" ||
				rule === "manifest.contribution_entry_invalid" ||
				rule === "manifest.contribution_duplicate"
			);
	}

	return false;
}

/** Author-only rules stricter than the server grammar; each fires only where the SDK pass stayed silent on that defect. */
function checkStricterAuthorRules(m: Record<string, unknown>, contributes: Record<string, unknown> | undefined, ctx: Context): void {
	if (nonEmptyString(m.version) && !isSemver(m.version))
		ctx.add(
			"plugin.json",
			ctx.line("version"),
			"error",
			"MANIFEST_VERSION_INVALID",
			`manifest version '${m.version}' must be a semantic version`,
		);
	if (nonEmptyString(m.entry) && m.entry.startsWith("./") && !isRelativeEntry(m.entry))
		ctx.add(
			"plugin.json",
			ctx.line("entry"),
			"error",
			"MANIFEST_ENTRY_INVALID",
			"manifest entry must be a relative path starting with './'",
		);

	if (contributes === undefined) return;
	if (nonEmptyString(contributes.ui) && contributes.ui.startsWith("./") && !isRelativeEntry(contributes.ui))
		contributionError("contributes.ui must be a relative path starting with './'", "contributes.ui", ctx);

	if (isArray(contributes.routes)) checkRouteContributions(contributes.routes, ctx);

	if (isArray(contributes.services)) {
		const seen = new Set<string>();
		for (let index = 0; index < contributes.services.length; index += 1) {
			const entry = contributes.services[index];
			if (!isRecord(entry)) continue;
			const field = `contributes.services[${index}]`;
			if (seen.has(display(entry.id))) contributionError(`${field} repeats a service id`, field, ctx);
			seen.add(display(entry.id));
		}
	}
}

/** Route method vocabulary, production path grammar, and same-method shape conflicts for contributed routes. */
function checkRouteContributions(routes: readonly unknown[], ctx: Context): void {
	const seenRoutes: Array<{ method: string; path: string; segments: readonly PluginRoutePathSegment[] }> = [];
	for (let index = 0; index < routes.length; index += 1) {
		const entry = routes[index];
		if (!isRecord(entry)) continue;
		const field = `contributes.routes[${index}]`;
		const method = entry.method;
		if (nonEmptyString(method) && !PLUGIN_HTTP_METHOD_SET.has(method))
			contributionError(`${field}.method must be one of ${PLUGIN_HTTP_METHODS.join(", ")}`, `${field}.method`, ctx);

		// Paths the SDK rule already refused (empty, non-string, no leading
		// '/') are reported there; grammar beyond that weak check is this
		// pass's job, with the shared production refusal message.
		const routePath = entry.path;
		if (!(nonEmptyString(routePath) && routePath.startsWith("/"))) continue;
		const parsed = parsePluginRoutePath(routePath);
		if (!parsed.ok) {
			contributionError(`${field}.path is invalid: ${parsed.refusal.message}`, `${field}.path`, ctx);
			continue;
		}
		if (!(nonEmptyString(method) && PLUGIN_HTTP_METHOD_SET.has(method))) continue;

		// Exact duplicates are already reported by the SDK duplicate rule;
		// only same-method shape conflicts remain for this pass.
		const exactDuplicate = seenRoutes.some((seen) => seen.method === method && seen.path === routePath);
		if (!exactDuplicate && seenRoutes.some((seen) => seen.method === method && pluginRouteSegmentsConflict(seen.segments, parsed.segments)))
			contributionError(`${field} conflicts with an existing route: ${method} ${routePath}`, field, ctx);
		seenRoutes.push({ method, path: routePath, segments: parsed.segments });
	}
}

function mapIssue(issue: ManifestIssue, ctx: Context): void {
	const { rule, path } = issue;
	const params = issue.params ?? {};
	const line = path === "" ? 1 : ctx.line(path.split(FIELD_ROOT_PATTERN)[0] ?? path);
	const add = ctx.add;

	switch (rule) {
		case "manifest.not_object":
			add("plugin.json", 1, "error", "MANIFEST_FIELD_INVALID", "manifest must be a JSON object");
			return;
		case "manifest.id_invalid":
			mapRequiredString("id", ctx);
			return;
		case "manifest.name_invalid":
			mapRequiredString("name", ctx);
			return;
		case "manifest.version_invalid":
			mapRequiredString("version", ctx);
			return;
		case "manifest.entry_invalid":
			mapRequiredString("entry", ctx);
			return;
		case "manifest.capabilities_invalid":
			add("plugin.json", line, "error", "MANIFEST_CAPABILITIES_INVALID", "manifest capabilities must be an array of non-empty strings");
			return;
		case "manifest.capabilities_empty":
			add("plugin.json", line, "error", "MANIFEST_CAPABILITIES_EMPTY", "manifest capabilities must contain at least one capability");
			return;
		case "manifest.capability_duplicate":
			add(
				"plugin.json",
				line,
				"error",
				"MANIFEST_CAPABILITY_DUPLICATE",
				`manifest capability '${display(params.capability)}' is declared more than once`,
			);
			return;
		case "manifest.capability_unsupported":
			add(
				"plugin.json",
				line,
				"error",
				"MANIFEST_CAPABILITY_UNKNOWN",
				`manifest capability '${display(params.capability)}' is not in PLUGIN_CAPABILITY_SET`,
			);
			return;
		case "manifest.description_invalid":
		case "manifest.license_invalid":
			add("plugin.json", line, "error", "MANIFEST_FIELD_INVALID", `manifest field '${path}' must be a non-empty string`);
			return;
		case "manifest.homepage_invalid":
			add(
				"plugin.json",
				line,
				"error",
				"MANIFEST_HOMEPAGE_INVALID",
				"manifest homepage must be an absolute http(s) URL or a site-relative path",
			);
			return;
		case "manifest.min_server_version_invalid":
			add(
				"plugin.json",
				line,
				"error",
				"MANIFEST_MIN_SERVER_VERSION_INVALID",
				`manifest minServerVersion must be a semantic version: ${display(valueAt(path, ctx))}`,
			);
			return;
		case "manifest.csp_invalid":
			add("plugin.json", line, "error", "MANIFEST_CSP_INVALID", "manifest csp must be an object");
			return;
		case "manifest.csp_directive_unsupported": {
			const directive = display(params.directive);
			add("plugin.json", line, "error", "MANIFEST_CSP_INVALID", `manifest csp directive '${directive}' is not supported`);
			return;
		}
		case "manifest.csp_directive_empty": {
			const directive = display(params.directive);
			const message = isArray(valueAt(path, ctx))
				? `manifest csp.${directive} must contain at least one source`
				: `manifest csp.${directive} must be an array of non-empty strings`;
			add("plugin.json", line, "error", "MANIFEST_CSP_INVALID", message);
			return;
		}
		case "manifest.csp_source_invalid": {
			const source = display(params.source);
			add("plugin.json", line, "error", "MANIFEST_CSP_INVALID", `manifest ${path} '${source}' is not a valid CSP source`);
			return;
		}
		case "manifest.csp_too_many_sources":
			add("plugin.json", line, "error", "MANIFEST_CSP_INVALID", `manifest csp has too many sources in total (max ${display(params.max)})`);
			return;
		case "manifest.api_version_unsupported":
			add(
				"plugin.json",
				line,
				"error",
				"MANIFEST_API_VERSION_INVALID",
				`manifest apiVersion ${display(valueAt(path, ctx))} must be 1 or 2`,
			);
			return;
		case "manifest.isolation_unsupported":
			add(
				"plugin.json",
				line,
				"error",
				"MANIFEST_ISOLATION_INVALID",
				`manifest isolation ${display(valueAt(path, ctx))} is not supported; use 'in-process'`,
			);
			return;
		case "manifest.permissions_invalid":
			add("plugin.json", line, "error", "MANIFEST_PERMISSIONS_INVALID", "manifest permissions must be an array");
			return;
		case "manifest.permissions_too_many":
			add(
				"plugin.json",
				line,
				"error",
				"MANIFEST_PERMISSIONS_INVALID",
				`manifest permissions has too many entries (max ${display(params.max)})`,
			);
			return;
		case "manifest.permission_invalid":
			if (path.endsWith(".name"))
				add(
					"plugin.json",
					line,
					"error",
					"MANIFEST_PERMISSION_UNKNOWN",
					`manifest ${path} '${display(valueAt(path, ctx))}' is not a capability`,
				);
			else add("plugin.json", line, "error", "MANIFEST_PERMISSION_INVALID", `manifest ${path} must be an object`);
			return;
		case "manifest.permission_unsupported":
			add("plugin.json", line, "error", "MANIFEST_PERMISSION_UNKNOWN", `manifest ${path} '${display(params.name)}' is not a capability`);
			return;
		case "manifest.permission_duplicate":
			add("plugin.json", line, "error", "MANIFEST_PERMISSION_DUPLICATE", `manifest repeats permission '${display(params.name)}'`);
			return;
		case "manifest.permission_reason_empty":
			add(
				"plugin.json",
				line,
				"error",
				"MANIFEST_PERMISSION_REASON_MISSING",
				`permission '${display(params.name)}' needs a non-empty reason`,
			);
			return;
		case "manifest.permissions_required":
			add("plugin.json", line, "error", "MANIFEST_PERMISSIONS_REQUIRED", "apiVersion 2 requires permissions for every capability");
			return;
		case "manifest.permission_missing":
			add(
				"plugin.json",
				line,
				"error",
				"MANIFEST_PERMISSION_MISSING",
				`apiVersion 2 is missing a permission for '${display(params.capability)}'`,
			);
			return;
		case "manifest.contributions_invalid":
			contributionError("contributes must be an object", "contributes", ctx);
			return;
		case "manifest.contribution_list_invalid":
			contributionError(`${path} must be an array`, path, ctx);
			return;
		case "manifest.contribution_list_too_many":
			contributionError(`${path} has too many entries (max ${display(params.max)})`, path, ctx);
			return;
		case "manifest.contributions_too_many":
			contributionError(`contributes has too many entries (max ${display(params.max)})`, "contributes", ctx);
			return;
		case "manifest.contribution_ui_invalid":
			contributionError("contributes.ui must be a relative path starting with './'", "contributes.ui", ctx);
			return;
		case "manifest.contribution_entry_invalid": {
			const parent = path.replace(INDEX_SUFFIX_PATTERN, "");
			if (parent === "contributes.events" || parent === "contributes.jobs")
				contributionError(
					`${parent} entry '${display(valueAt(path, ctx))}' is longer than ${PLUGIN_MANIFEST_MAX_ID_LENGTH} characters`,
					parent,
					ctx,
				);
			else contributionError(`${path} must be an object`, path, ctx);
			return;
		}
		case "manifest.contribution_duplicate": {
			const parent = path.replace(INDEX_SUFFIX_PATTERN, "");
			if (parent === "contributes.events" || parent === "contributes.jobs")
				contributionError(`${parent} repeats '${display(valueAt(path, ctx))}'`, parent, ctx);
			else contributionError(`${path} is registered more than once`, path, ctx);
			return;
		}
		case "manifest.operation_id_invalid":
			contributionError(`${path} is not a valid operation id`, path.slice(0, -".id".length), ctx);
			return;
		case "manifest.operation_phase_unsupported":
			contributionError(`${path} must be one of ${PLUGIN_OPERATION_PHASE_LIST.join(", ")}`, path, ctx);
			return;
		case "manifest.operation_priority_invalid":
			contributionError(`${path} must be an integer`, path, ctx);
			return;
		case "manifest.provider_id_invalid":
			contributionError(`${path} is not a valid provider id`, path.slice(0, -".id".length), ctx);
			return;
		case "manifest.provider_kind_unsupported":
			contributionError(`${path} must be one of ${PLUGIN_PROVIDER_KINDS.join(", ")}`, path, ctx);
			return;
		case "manifest.provider_kind_limit": {
			const kind = display(params.kind);
			if (ctx.providerKindsReported.has(kind)) return;
			ctx.providerKindsReported.add(kind);
			contributionError(
				`contributes.providers has too many '${kind}' providers (max ${display(params.max)})`,
				"contributes.providers",
				ctx,
			);
			return;
		}
		case "manifest.route_invalid": {
			const entry = valueAt(path, ctx);
			const record = isRecord(entry) ? entry : undefined;
			if (record === undefined || !nonEmptyString(record.method))
				contributionError(`${path}.method must be one of ${PLUGIN_HTTP_METHODS.join(", ")}`, `${path}.method`, ctx);
			if (record === undefined || !(nonEmptyString(record.path) && record.path.startsWith("/")))
				contributionError(`${path}.path must be a non-empty string starting with '/'`, `${path}.path`, ctx);
			return;
		}
		case "manifest.route_access_unsupported":
			contributionError(`${path} must be public, user or admin`, path, ctx);
			return;
		case "manifest.dependencies_invalid":
			add("plugin.json", line, "error", "MANIFEST_DEPENDENCY_INVALID", "manifest dependencies must be an array");
			return;
		case "manifest.dependencies_too_many":
			add(
				"plugin.json",
				line,
				"error",
				"MANIFEST_DEPENDENCY_INVALID",
				`manifest dependencies has too many entries (max ${display(params.max)})`,
			);
			return;
		case "manifest.dependency_invalid":
			if (path.endsWith(".id"))
				add("plugin.json", line, "error", "MANIFEST_DEPENDENCY_INVALID", `manifest ${path} must be a valid plugin id`);
			else if (path.endsWith(".optional"))
				add("plugin.json", line, "error", "MANIFEST_DEPENDENCY_INVALID", `manifest ${path} must be a boolean`);
			else add("plugin.json", line, "error", "MANIFEST_DEPENDENCY_INVALID", `manifest ${path} must be an object`);
			return;
		case "manifest.dependency_duplicate":
			add(
				"plugin.json",
				line,
				"error",
				"MANIFEST_DEPENDENCY_DUPLICATE",
				`manifest repeats dependency '${display(valueAt(`${path}.id`, ctx))}'`,
			);
			return;
		case "manifest.conflicts_invalid":
			add("plugin.json", line, "error", "MANIFEST_DEPENDENCY_INVALID", "manifest conflictsWith must be an array of plugin ids");
			return;
		case "manifest.conflicts_too_many":
			add(
				"plugin.json",
				line,
				"error",
				"MANIFEST_DEPENDENCY_INVALID",
				`manifest conflictsWith has too many entries (max ${display(params.max)})`,
			);
			return;
		case "manifest.conflict_invalid":
			add(
				"plugin.json",
				line,
				"error",
				"MANIFEST_DEPENDENCY_INVALID",
				`manifest ${path} '${display(valueAt(path, ctx))}' must be a valid plugin id`,
			);
			return;
		case "manifest.conflict_duplicate":
			add("plugin.json", line, "error", "MANIFEST_DEPENDENCY_DUPLICATE", `manifest repeats conflict '${display(valueAt(path, ctx))}'`);
			return;
		case "manifest.dependency_conflict_overlap":
			add(
				"plugin.json",
				line,
				"error",
				"MANIFEST_DEPENDENCY_CONFLICT",
				`manifest ${path} '${display(valueAt(path, ctx))}' is both a dependency and a conflict`,
			);
			return;
		case "manifest.service_contracts_invalid":
			contributionError(`${path} must be an array`, path, ctx);
			return;
		case "manifest.service_contracts_too_many":
			contributionError(`${path} has too many entries (max ${display(params.max)})`, path, ctx);
			return;
		case "manifest.service_contract_invalid":
			mapServiceContractInvalid(path, ctx);
			return;
		case "manifest.service_contract_duplicate":
			contributionError(`${path} repeats a service id`, path, ctx);
			return;
		case "manifest.hosts_invalid":
			add("plugin.json", line, "error", "MANIFEST_HOSTS_INVALID", "manifest hosts must be an array of non-empty strings");
			return;
		case "manifest.hosts_too_many":
			add("plugin.json", line, "error", "MANIFEST_HOSTS_INVALID", `manifest hosts has too many entries (max ${display(params.max)})`);
			return;
		case "manifest.host_invalid":
			add(
				"plugin.json",
				line,
				"error",
				"MANIFEST_HOST_INVALID",
				`manifest ${path} '${display(valueAt(path, ctx))}' must be a plain http(s) host without wildcard or path`,
			);
			return;
		case "manifest.host_wildcard_unsupported":
			add(
				"plugin.json",
				line,
				"error",
				"MANIFEST_HOST_INVALID",
				`manifest ${path} '${display(params.host)}' must be a plain http(s) host without wildcard or path`,
			);
			return;
		case "manifest.quotas_invalid":
			add("plugin.json", line, "error", "MANIFEST_QUOTAS_INVALID", "manifest quotas must be an object");
			return;
		case "manifest.quota_invalid":
			add(
				"plugin.json",
				line,
				"error",
				"MANIFEST_QUOTA_INVALID",
				`manifest ${path} must be a number greater than 0 and at most ${display(params.max)}`,
			);
			return;
		case "manifest.checksum_invalid":
			add("plugin.json", line, "error", "MANIFEST_CHECKSUM_INVALID", "manifest checksum must be sha256-<64 lowercase hex chars>");
			return;
		case "manifest.signature_invalid":
			add("plugin.json", line, "error", "MANIFEST_SIGNATURE_INVALID", "manifest signature must be base64url (32-512 chars)");
			return;
		default:
			add("plugin.json", line, "error", "MANIFEST_FIELD_INVALID", `manifest invalid at ${path}`);
			return;
	}
}

function mapRequiredString(field: string, ctx: Context): void {
	const value = ctx.value[field];
	if (value === undefined) {
		ctx.add("plugin.json", 1, "error", "MANIFEST_FIELD_REQUIRED", `manifest requires field '${field}'`);
		return;
	}
	if (!nonEmptyString(value)) {
		ctx.add("plugin.json", ctx.line(field), "error", "MANIFEST_FIELD_INVALID", `manifest field '${field}' must be a non-empty string`);
		return;
	}
	switch (field) {
		case "id":
			ctx.add(
				"plugin.json",
				ctx.line(field),
				"error",
				"MANIFEST_ID_INVALID",
				`manifest id '${value}' must match ${PLUGIN_ID_PATTERN.source}`,
			);
			return;
		case "entry":
			ctx.add(
				"plugin.json",
				ctx.line(field),
				"error",
				"MANIFEST_ENTRY_INVALID",
				"manifest entry must be a relative path starting with './'",
			);
			return;
		default:
			// name/version are reported as field errors above; a non-empty
			// invalid version is the stricter semver supplement's job.
			ctx.add("plugin.json", ctx.line(field), "error", "MANIFEST_FIELD_INVALID", `manifest field '${field}' must be a non-empty string`);
			return;
	}
}

function mapServiceContractInvalid(path: string, ctx: Context): void {
	if (path.startsWith("dependencies[")) {
		ctx.add("plugin.json", ctx.line("dependencies"), "error", "MANIFEST_DEPENDENCY_INVALID", `manifest ${path} must be a non-empty string`);
		return;
	}
	if (path.endsWith(".id")) contributionError(`${path} is not a valid service id`, path.slice(0, -".id".length), ctx);
	else if (path.endsWith(".version")) contributionError(`${path} must be a non-empty string`, path, ctx);
	else contributionError(`${path} must be an object`, path, ctx);
}

function contributionError(message: string, field: string, ctx: Context): void {
	const root = field.split(FIELD_ROOT_PATTERN)[0] ?? "contributes";
	ctx.add("plugin.json", ctx.line(root), "error", "MANIFEST_CONTRIBUTION_INVALID", `manifest ${message} (${field})`);
}

/** Reads `contributes.routes[0].method`-style paths out of the parsed manifest. */
function valueAt(path: string, ctx: Context): unknown {
	let current: unknown = ctx.value;
	for (const part of path.replaceAll(INDEX_PATTERN, ".$1").split(".")) {
		if (part === "") continue;
		if (isArray(current)) {
			const index = Number(part);
			current = Number.isInteger(index) ? current[index] : undefined;
		} else if (isRecord(current)) current = current[part];
		else return undefined;
	}

	return current;
}
