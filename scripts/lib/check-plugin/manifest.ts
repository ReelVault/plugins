/** Manifest v1/v2 checks. Codes and messages are stable output, not internal details. */
import {
	PLUGIN_CAPABILITY_SET,
	PLUGIN_CHECKSUM_PATTERN,
	PLUGIN_CONTRIBUTION_LIMITS,
	PLUGIN_CSP_DIRECTIVE_SET,
	PLUGIN_HOST_NAME_PATTERN,
	PLUGIN_HTTP_METHODS,
	PLUGIN_ID_PATTERN,
	PLUGIN_MANIFEST_MAX_CONFLICTS,
	PLUGIN_MANIFEST_MAX_DEPENDENCIES,
	PLUGIN_MANIFEST_MAX_HOST_LENGTH,
	PLUGIN_MANIFEST_MAX_HOSTS,
	PLUGIN_MANIFEST_MAX_ID_LENGTH,
	PLUGIN_MANIFEST_MAX_PERMISSIONS,
	PLUGIN_MANIFEST_MAX_SERVICES,
	PLUGIN_MANIFEST_MAX_VERSION_LENGTH,
	PLUGIN_OPERATION_ID_PATTERN,
	PLUGIN_OPERATION_PHASE_LIST,
	PLUGIN_OPERATION_PHASE_SET,
	PLUGIN_PROVIDER_KIND_MAXIMA,
	PLUGIN_PROVIDER_KINDS,
	PLUGIN_QUOTA_MAX,
	PLUGIN_ROUTE_ACCESS_LEVEL_SET,
	PLUGIN_SIGNATURE_PATTERN,
	SERVICE_ID_PATTERN,
} from "@reelvault/sdk/plugin";
import {
	type AddDiagnostic,
	display,
	isArray,
	isRecord,
	isRelativeEntry,
	isSafeHref,
	isSemver,
	type JsonDocument,
	jsonLine,
	nonEmptyString,
	stringList,
} from "./common";

const FIELD_ROOT_PATTERN = /[.[]/;
const HOST_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:"]);
const PROVIDER_KINDS: ReadonlySet<string> = new Set(PLUGIN_PROVIDER_KINDS);
const PLUGIN_HTTP_METHOD_SET: ReadonlySet<string> = new Set(PLUGIN_HTTP_METHODS);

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
	readonly add: AddDiagnostic;
	readonly line: (field: string) => number;
}

export function checkManifest(doc: JsonDocument, add: AddDiagnostic): ManifestSnapshot {
	const m = doc.value;
	const ctx: Context = { doc, add, line: (field) => jsonLine(doc.text, [field]) };

	const id = requiredString(m.id, "id", ctx);
	const name = requiredString(m.name, "name", ctx);
	const version = requiredString(m.version, "version", ctx);
	const entry = requiredString(m.entry, "entry", ctx);
	const capabilities = checkCapabilities(m.capabilities, ctx);

	if (id !== undefined && !PLUGIN_ID_PATTERN.test(id))
		add("plugin.json", ctx.line("id"), "error", "MANIFEST_ID_INVALID", `manifest id '${id}' must match ${PLUGIN_ID_PATTERN.source}`);
	if (version !== undefined && !isSemver(version))
		add(
			"plugin.json",
			ctx.line("version"),
			"error",
			"MANIFEST_VERSION_INVALID",
			`manifest version '${version}' must be a semantic version`,
		);
	if (entry !== undefined && !isRelativeEntry(entry))
		add("plugin.json", ctx.line("entry"), "error", "MANIFEST_ENTRY_INVALID", "manifest entry must be a relative path starting with './'");

	if (m.description !== undefined && !nonEmptyString(m.description)) optionalStringError("description", ctx);
	if (m.homepage !== undefined && !isSafeHref(m.homepage))
		add(
			"plugin.json",
			ctx.line("homepage"),
			"error",
			"MANIFEST_HOMEPAGE_INVALID",
			"manifest homepage must be an absolute http(s) URL or a site-relative path",
		);
	if (m.license !== undefined && !nonEmptyString(m.license)) optionalStringError("license", ctx);
	if (m.minServerVersion !== undefined && !(nonEmptyString(m.minServerVersion) && isSemver(m.minServerVersion)))
		add(
			"plugin.json",
			ctx.line("minServerVersion"),
			"error",
			"MANIFEST_MIN_SERVER_VERSION_INVALID",
			`manifest minServerVersion must be a semantic version: ${display(m.minServerVersion)}`,
		);

	const apiVersion = m.apiVersion === 2 ? 2 : 1;
	if (m.apiVersion !== undefined && m.apiVersion !== 1 && m.apiVersion !== 2)
		add(
			"plugin.json",
			ctx.line("apiVersion"),
			"error",
			"MANIFEST_API_VERSION_INVALID",
			`manifest apiVersion ${display(m.apiVersion)} must be 1 or 2`,
		);
	if (m.isolation !== undefined && m.isolation !== "in-process")
		add(
			"plugin.json",
			ctx.line("isolation"),
			"error",
			"MANIFEST_ISOLATION_INVALID",
			`manifest isolation ${display(m.isolation)} is not supported; use 'in-process'`,
		);

	checkPermissions(m.permissions, capabilities, apiVersion, ctx);
	checkContributions(m.contributes, ctx);
	checkDependencies(m, ctx);
	checkHosts(m.hosts, ctx);
	checkQuotas(m.quotas, ctx);
	checkDigest(m.checksum, "checksum", PLUGIN_CHECKSUM_PATTERN, "sha256-<64 lowercase hex chars>", ctx);
	checkDigest(m.signature, "signature", PLUGIN_SIGNATURE_PATTERN, "base64url (32-512 chars)", ctx);
	checkCsp(m.csp, ctx);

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
		id,
		name,
		version,
		capabilities,
		minServerVersion: nonEmptyString(m.minServerVersion) ? m.minServerVersion : undefined,
		apiVersion,
	};
}

function optionalStringError(field: string, ctx: Context): void {
	ctx.add("plugin.json", ctx.line(field), "error", "MANIFEST_FIELD_INVALID", `manifest field '${field}' must be a non-empty string`);
}

function requiredString(value: unknown, field: string, ctx: Context): string | undefined {
	if (value === undefined) {
		ctx.add("plugin.json", 1, "error", "MANIFEST_FIELD_REQUIRED", `manifest requires field '${field}'`);

		return undefined;
	}
	if (!nonEmptyString(value)) {
		ctx.add("plugin.json", ctx.line(field), "error", "MANIFEST_FIELD_INVALID", `manifest field '${field}' must be a non-empty string`);

		return undefined;
	}

	return value;
}

function checkCapabilities(value: unknown, ctx: Context): string[] {
	const line = ctx.line("capabilities");
	const capabilities = stringList(value);
	if (!capabilities) {
		ctx.add("plugin.json", line, "error", "MANIFEST_CAPABILITIES_INVALID", "manifest capabilities must be an array of non-empty strings");

		return [];
	}
	if (capabilities.length === 0)
		ctx.add("plugin.json", line, "error", "MANIFEST_CAPABILITIES_EMPTY", "manifest capabilities must contain at least one capability");

	const seen = new Set<string>();
	for (const capability of capabilities) {
		if (!PLUGIN_CAPABILITY_SET.has(capability))
			ctx.add(
				"plugin.json",
				line,
				"error",
				"MANIFEST_CAPABILITY_UNKNOWN",
				`manifest capability '${capability}' is not in PLUGIN_CAPABILITY_SET`,
			);
		if (seen.has(capability))
			ctx.add(
				"plugin.json",
				line,
				"error",
				"MANIFEST_CAPABILITY_DUPLICATE",
				`manifest capability '${capability}' is declared more than once`,
			);
		seen.add(capability);
	}

	return capabilities;
}

function checkPermissions(value: unknown, capabilities: readonly string[], apiVersion: 1 | 2, ctx: Context): void {
	const line = ctx.line("permissions");
	if (value === undefined) {
		if (apiVersion === 2)
			ctx.add("plugin.json", line, "error", "MANIFEST_PERMISSIONS_REQUIRED", "apiVersion 2 requires permissions for every capability");

		return;
	}
	if (!isArray(value)) {
		ctx.add("plugin.json", line, "error", "MANIFEST_PERMISSIONS_INVALID", "manifest permissions must be an array");
		if (apiVersion === 2)
			ctx.add("plugin.json", line, "error", "MANIFEST_PERMISSIONS_REQUIRED", "apiVersion 2 requires permissions for every capability");

		return;
	}
	if (value.length > PLUGIN_MANIFEST_MAX_PERMISSIONS)
		ctx.add(
			"plugin.json",
			line,
			"error",
			"MANIFEST_PERMISSIONS_INVALID",
			`manifest permissions has too many entries (max ${PLUGIN_MANIFEST_MAX_PERMISSIONS})`,
		);

	const granted = new Set<string>();
	for (let index = 0; index < value.length; index += 1) {
		const entry = value[index];
		const field = `permissions[${index}]`;
		if (!isRecord(entry)) {
			ctx.add("plugin.json", line, "error", "MANIFEST_PERMISSION_INVALID", `manifest ${field} must be an object`);
			continue;
		}
		const name = entry.name;
		if (!(nonEmptyString(name) && PLUGIN_CAPABILITY_SET.has(name))) {
			ctx.add("plugin.json", line, "error", "MANIFEST_PERMISSION_UNKNOWN", `manifest ${field}.name '${display(name)}' is not a capability`);
			continue;
		}
		if (granted.has(name)) ctx.add("plugin.json", line, "error", "MANIFEST_PERMISSION_DUPLICATE", `manifest repeats permission '${name}'`);
		if (!nonEmptyString(entry.reason))
			ctx.add("plugin.json", line, "error", "MANIFEST_PERMISSION_REASON_MISSING", `permission '${name}' needs a non-empty reason`);
		granted.add(name);
	}

	if (apiVersion !== 2) return;
	for (const capability of capabilities) {
		if (granted.has(capability)) continue;
		ctx.add("plugin.json", line, "error", "MANIFEST_PERMISSION_MISSING", `apiVersion 2 is missing a permission for '${capability}'`);
	}
}

function checkContributions(value: unknown, ctx: Context): void {
	if (value === undefined) return;
	if (!isRecord(value)) {
		addContributionError("contributes must be an object", "contributes", ctx);
		return;
	}

	let total = checkOperationContributions(value.operations, ctx);
	total += checkContributionIds(value.events, "contributes.events", PLUGIN_CONTRIBUTION_LIMITS.events, ctx);
	total += checkProviders(value.providers, ctx);
	total += checkRoutes(value.routes, ctx);
	total += checkContributionIds(value.jobs, "contributes.jobs", PLUGIN_CONTRIBUTION_LIMITS.jobs, ctx);
	if (value.ui !== undefined && !(nonEmptyString(value.ui) && isRelativeEntry(value.ui)))
		addContributionError("contributes.ui must be a relative path starting with './'", "contributes.ui", ctx);
	total += checkServices(value.services, "contributes.services", ctx, PLUGIN_CONTRIBUTION_LIMITS.services);
	if (total > PLUGIN_CONTRIBUTION_LIMITS.total)
		addContributionError(`contributes has too many entries (max ${PLUGIN_CONTRIBUTION_LIMITS.total})`, "contributes", ctx);
}

/** Reports a list longer than its SDK cap and returns its raw length for the total cap (0 when not an array). */
function checkContributionLimit(value: unknown, field: string, max: number, ctx: Context): number {
	const count = isArray(value) ? value.length : 0;
	if (count > max) addContributionError(`${field} has too many entries (max ${max})`, field, ctx);

	return count;
}

function addContributionError(message: string, field: string, ctx: Context): void {
	const root = field.split(FIELD_ROOT_PATTERN)[0] ?? "contributes";
	ctx.add("plugin.json", ctx.line(root), "error", "MANIFEST_CONTRIBUTION_INVALID", `manifest ${message} (${field})`);
}

function contributionEntry(
	value: unknown,
	field: string,
	ctx: Context,
	check: (entry: Record<string, unknown>, field: string) => void,
): void {
	if (!isArray(value)) {
		addContributionError(`${field} must be an array`, field, ctx);
		return;
	}
	for (let index = 0; index < value.length; index += 1) {
		const entry = value[index];
		const itemField = `${field}[${index}]`;
		if (!isRecord(entry)) {
			addContributionError(`${itemField} must be an object`, itemField, ctx);
			continue;
		}
		check(entry, itemField);
	}
}

function checkOperationContributions(value: unknown, ctx: Context): number {
	if (value === undefined) return 0;
	const count = checkContributionLimit(value, "contributes.operations", PLUGIN_CONTRIBUTION_LIMITS.operations, ctx);
	const seen = new Set<string>();
	contributionEntry(value, "contributes.operations", ctx, (entry, field) => {
		const id = entry.id;
		if (!nonEmptyString(id) || id.length > PLUGIN_MANIFEST_MAX_ID_LENGTH || !PLUGIN_OPERATION_ID_PATTERN.test(id))
			addContributionError(`${field}.id is not a valid operation id`, field, ctx);
		if (typeof entry.phase !== "string" || !PLUGIN_OPERATION_PHASE_SET.has(entry.phase))
			addContributionError(`${field}.phase must be one of ${PLUGIN_OPERATION_PHASE_LIST.join(", ")}`, `${field}.phase`, ctx);
		if (entry.priority !== undefined && !(typeof entry.priority === "number" && Number.isInteger(entry.priority)))
			addContributionError(`${field}.priority must be an integer`, `${field}.priority`, ctx);
		const key = `${display(id)}:${display(entry.phase)}`;
		if (seen.has(key)) addContributionError(`${field} is registered more than once`, field, ctx);
		seen.add(key);
	});

	return count;
}

function checkContributionIds(value: unknown, field: string, max: number, ctx: Context): number {
	if (value === undefined) return 0;
	const count = checkContributionLimit(value, field, max, ctx);
	const items = stringList(value);
	if (!items) {
		addContributionError(`${field} must be an array of non-empty strings`, field, ctx);

		return count;
	}
	const seen = new Set<string>();
	for (const item of items) {
		if (item.length > PLUGIN_MANIFEST_MAX_ID_LENGTH)
			addContributionError(`${field} entry '${item}' is longer than ${PLUGIN_MANIFEST_MAX_ID_LENGTH} characters`, field, ctx);
		if (seen.has(item)) addContributionError(`${field} repeats '${item}'`, field, ctx);
		seen.add(item);
	}

	return count;
}

function checkProviders(value: unknown, ctx: Context): number {
	if (value === undefined) return 0;
	const count = checkContributionLimit(value, "contributes.providers", PLUGIN_CONTRIBUTION_LIMITS.providers, ctx);
	const seen = new Set<string>();
	const perKind = new Map<string, number>();
	contributionEntry(value, "contributes.providers", ctx, (entry, field) => {
		if (!(nonEmptyString(entry.id) && entry.id.length <= PLUGIN_MANIFEST_MAX_ID_LENGTH && PLUGIN_OPERATION_ID_PATTERN.test(entry.id)))
			addContributionError(`${field}.id is not a valid provider id`, field, ctx);
		if (typeof entry.kind !== "string" || !PROVIDER_KINDS.has(entry.kind))
			addContributionError(`${field}.kind must be one of ${[...PROVIDER_KINDS].join(", ")}`, `${field}.kind`, ctx);
		if (typeof entry.kind === "string" && PROVIDER_KINDS.has(entry.kind)) perKind.set(entry.kind, (perKind.get(entry.kind) ?? 0) + 1);
		const key = `${display(entry.id)}:${display(entry.kind)}`;
		if (seen.has(key)) addContributionError(`${field} is registered more than once`, field, ctx);
		seen.add(key);
	});
	for (const kind of PLUGIN_PROVIDER_KINDS) {
		const kindCount = perKind.get(kind) ?? 0;
		const max = PLUGIN_PROVIDER_KIND_MAXIMA[kind];
		if (kindCount > max)
			addContributionError(`contributes.providers has too many '${kind}' providers (max ${max})`, "contributes.providers", ctx);
	}

	return count;
}

function checkRoutes(value: unknown, ctx: Context): number {
	if (value === undefined) return 0;
	const count = checkContributionLimit(value, "contributes.routes", PLUGIN_CONTRIBUTION_LIMITS.routes, ctx);
	const seen = new Set<string>();
	contributionEntry(value, "contributes.routes", ctx, (entry, field) => {
		if (typeof entry.method !== "string" || !PLUGIN_HTTP_METHOD_SET.has(entry.method))
			addContributionError(`${field}.method must be one of ${PLUGIN_HTTP_METHODS.join(", ")}`, `${field}.method`, ctx);
		if (!(nonEmptyString(entry.path) && entry.path.startsWith("/")))
			addContributionError(`${field}.path must be a non-empty string starting with '/'`, `${field}.path`, ctx);
		if (typeof entry.access !== "string" || !PLUGIN_ROUTE_ACCESS_LEVEL_SET.has(entry.access))
			addContributionError(`${field}.access must be public, user or admin`, `${field}.access`, ctx);
		const key = `${typeof entry.method === "string" ? entry.method.toUpperCase() : display(entry.method)}:${display(entry.path)}`;
		if (seen.has(key)) addContributionError(`${field} is registered more than once`, field, ctx);
		seen.add(key);
	});

	return count;
}

function checkServices(value: unknown, field: string, ctx: Context, max?: number): number {
	if (value === undefined) return 0;
	let count = isArray(value) ? value.length : 0;
	if (max !== undefined) count = checkContributionLimit(value, field, max, ctx);
	const seen = new Set<string>();
	contributionEntry(value, field, ctx, (entry, itemField) => {
		if (!(nonEmptyString(entry.id) && entry.id.length <= PLUGIN_MANIFEST_MAX_ID_LENGTH && SERVICE_ID_PATTERN.test(entry.id)))
			addContributionError(`${itemField}.id is not a valid service id`, itemField, ctx);
		if (!(nonEmptyString(entry.version) && entry.version.length <= PLUGIN_MANIFEST_MAX_VERSION_LENGTH))
			addContributionError(`${itemField}.version must be a non-empty string`, `${itemField}.version`, ctx);
		if (seen.has(display(entry.id))) addContributionError(`${itemField} repeats a service id`, itemField, ctx);
		seen.add(display(entry.id));
	});

	return count;
}

function checkDependencies(m: Record<string, unknown>, ctx: Context): void {
	const ids = checkDependencyList(m.dependencies, ctx);
	checkServices(m.provides, "provides", ctx, PLUGIN_MANIFEST_MAX_SERVICES);
	checkServices(m.requires, "requires", ctx, PLUGIN_MANIFEST_MAX_SERVICES);
	checkConflicts(m.conflictsWith, ids, ctx);
}

function checkDependencyList(value: unknown, ctx: Context): Set<string> {
	const ids = new Set<string>();
	if (value === undefined) return ids;
	const line = ctx.line("dependencies");
	if (!isArray(value)) {
		ctx.add("plugin.json", line, "error", "MANIFEST_DEPENDENCY_INVALID", "manifest dependencies must be an array");
		return ids;
	}
	if (value.length > PLUGIN_MANIFEST_MAX_DEPENDENCIES)
		ctx.add(
			"plugin.json",
			line,
			"error",
			"MANIFEST_DEPENDENCY_INVALID",
			`manifest dependencies has too many entries (max ${PLUGIN_MANIFEST_MAX_DEPENDENCIES})`,
		);

	for (let index = 0; index < value.length; index += 1) {
		const entry = value[index];
		const field = `dependencies[${index}]`;
		if (!isRecord(entry)) {
			ctx.add("plugin.json", line, "error", "MANIFEST_DEPENDENCY_INVALID", `manifest ${field} must be an object`);
			continue;
		}
		const id = entry.id;
		if (!(nonEmptyString(id) && id.length <= PLUGIN_MANIFEST_MAX_ID_LENGTH && PLUGIN_ID_PATTERN.test(id)))
			ctx.add("plugin.json", line, "error", "MANIFEST_DEPENDENCY_INVALID", `manifest ${field}.id must be a valid plugin id`);
		if (!(nonEmptyString(entry.version) && entry.version.length <= PLUGIN_MANIFEST_MAX_VERSION_LENGTH))
			ctx.add("plugin.json", line, "error", "MANIFEST_DEPENDENCY_INVALID", `manifest ${field}.version must be a non-empty string`);
		if (entry.optional !== undefined && typeof entry.optional !== "boolean")
			ctx.add("plugin.json", line, "error", "MANIFEST_DEPENDENCY_INVALID", `manifest ${field}.optional must be a boolean`);
		if (typeof id === "string" && ids.has(id))
			ctx.add("plugin.json", line, "error", "MANIFEST_DEPENDENCY_DUPLICATE", `manifest repeats dependency '${id}'`);
		if (typeof id === "string") ids.add(id);
	}

	return ids;
}

function checkConflicts(value: unknown, ids: ReadonlySet<string>, ctx: Context): void {
	if (value === undefined) return;
	const line = ctx.line("conflictsWith");
	const conflicts = stringList(value);
	if (!conflicts) {
		ctx.add("plugin.json", line, "error", "MANIFEST_DEPENDENCY_INVALID", "manifest conflictsWith must be an array of plugin ids");
		return;
	}
	if (conflicts.length > PLUGIN_MANIFEST_MAX_CONFLICTS)
		ctx.add(
			"plugin.json",
			line,
			"error",
			"MANIFEST_DEPENDENCY_INVALID",
			`manifest conflictsWith has too many entries (max ${PLUGIN_MANIFEST_MAX_CONFLICTS})`,
		);

	const seen = new Set<string>();
	for (let index = 0; index < conflicts.length; index += 1) {
		const id = conflicts[index];
		const field = `conflictsWith[${index}]`;
		if (id.length > PLUGIN_MANIFEST_MAX_ID_LENGTH || !PLUGIN_ID_PATTERN.test(id))
			ctx.add("plugin.json", line, "error", "MANIFEST_DEPENDENCY_INVALID", `manifest ${field} '${id}' must be a valid plugin id`);
		if (seen.has(id)) ctx.add("plugin.json", line, "error", "MANIFEST_DEPENDENCY_DUPLICATE", `manifest repeats conflict '${id}'`);
		if (ids.has(id))
			ctx.add(
				"plugin.json",
				line,
				"error",
				"MANIFEST_DEPENDENCY_CONFLICT",
				`manifest ${field} '${id}' is both a dependency and a conflict`,
			);
		seen.add(id);
	}
}

function checkHosts(value: unknown, ctx: Context): void {
	if (value === undefined) return;
	const hosts = stringList(value);
	if (!hosts) {
		ctx.add("plugin.json", ctx.line("hosts"), "error", "MANIFEST_HOSTS_INVALID", "manifest hosts must be an array of non-empty strings");
		return;
	}
	if (hosts.length > PLUGIN_MANIFEST_MAX_HOSTS)
		ctx.add(
			"plugin.json",
			ctx.line("hosts"),
			"error",
			"MANIFEST_HOSTS_INVALID",
			`manifest hosts has too many entries (max ${PLUGIN_MANIFEST_MAX_HOSTS})`,
		);
	for (let index = 0; index < hosts.length; index += 1) {
		const host = hosts[index];
		if (host.length > PLUGIN_MANIFEST_MAX_HOST_LENGTH || host.startsWith("//") || host.includes("*")) {
			hostError(index, host, ctx);
			continue;
		}
		try {
			const url = new URL(host.includes("://") ? host : `https://${host}`);
			if (
				!HOST_PROTOCOLS.has(url.protocol) ||
				url.pathname !== "/" ||
				url.search ||
				url.hash ||
				url.username ||
				url.password ||
				!PLUGIN_HOST_NAME_PATTERN.test(url.hostname)
			)
				hostError(index, host, ctx);
		} catch {
			hostError(index, host, ctx);
		}
	}
}

function hostError(index: number, host: string, ctx: Context): void {
	ctx.add(
		"plugin.json",
		ctx.line("hosts"),
		"error",
		"MANIFEST_HOST_INVALID",
		`manifest hosts[${index}] '${host}' must be a plain http(s) host without wildcard or path`,
	);
}

function checkQuotas(value: unknown, ctx: Context): void {
	if (value === undefined) return;
	if (!isRecord(value)) {
		ctx.add("plugin.json", ctx.line("quotas"), "error", "MANIFEST_QUOTAS_INVALID", "manifest quotas must be an object");
		return;
	}
	for (const [name, max] of Object.entries(PLUGIN_QUOTA_MAX)) {
		const quota = value[name];
		if (quota === undefined) continue;
		if (typeof quota !== "number" || !Number.isFinite(quota) || quota <= 0 || quota > max)
			ctx.add(
				"plugin.json",
				ctx.line("quotas"),
				"error",
				"MANIFEST_QUOTA_INVALID",
				`manifest quotas.${name} must be a number greater than 0 and at most ${max}`,
			);
	}
}

function checkDigest(value: unknown, field: "checksum" | "signature", pattern: RegExp, format: string, ctx: Context): void {
	if (value === undefined) return;
	if (typeof value !== "string" || !pattern.test(value))
		ctx.add("plugin.json", ctx.line(field), "error", `MANIFEST_${field.toUpperCase()}_INVALID`, `manifest ${field} must be ${format}`);
}

function checkCsp(value: unknown, ctx: Context): void {
	if (value === undefined) return;
	if (!isRecord(value)) {
		ctx.add("plugin.json", ctx.line("csp"), "error", "MANIFEST_CSP_INVALID", "manifest csp must be an object");
		return;
	}
	for (const [directive, sources] of Object.entries(value)) {
		if (!PLUGIN_CSP_DIRECTIVE_SET.has(directive))
			ctx.add("plugin.json", ctx.line("csp"), "error", "MANIFEST_CSP_INVALID", `manifest csp directive '${directive}' is not supported`);
		if (!stringList(sources))
			ctx.add(
				"plugin.json",
				ctx.line("csp"),
				"error",
				"MANIFEST_CSP_INVALID",
				`manifest csp.${directive} must be an array of non-empty strings`,
			);
	}
}
