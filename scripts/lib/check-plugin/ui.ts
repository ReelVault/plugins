/** UI manifest checks, including surface references and common declarative schema shapes. */
import {
	PLUGIN_DIALOG_SIZES,
	PLUGIN_SLOT_NAMES,
	PLUGIN_TAB_HOST_NAMES,
	PLUGIN_UI_CUSTOM_ELEMENT_PATTERN,
	PLUGIN_UI_ID_PATTERN,
	PLUGIN_UI_PAGE_PATH_PATTERN,
} from "@reelvault/sdk/plugin";
import {
	type AddDiagnostic,
	display,
	isArray,
	isLocalizedText,
	isPluginSubPath,
	isRecord,
	isRelativeEntry,
	isSafeHref,
	type JsonDocument,
	jsonLine,
	nonEmptyString,
} from "./common";
import type { ManifestSnapshot } from "./manifest";
import { checkSchema } from "./schema";

const DIALOG_SIZES: ReadonlySet<string> = new Set<string>(PLUGIN_DIALOG_SIZES);
const SLOT_NAMES: ReadonlySet<string> = new Set<string>(PLUGIN_SLOT_NAMES);
const TAB_HOSTS: ReadonlySet<string> = new Set<string>(PLUGIN_TAB_HOST_NAMES);
/** Page nav modes as strings; boolean `false` (no nav) is handled separately, the server rejects the string "false". */
const NAV_MODES: ReadonlySet<string> = new Set(["user", "admin"]);

interface Context {
	readonly doc: JsonDocument;
	readonly add: AddDiagnostic;
	readonly line: (field: string) => number;
}

export function checkUi(doc: JsonDocument, manifest: ManifestSnapshot | undefined, add: AddDiagnostic): void {
	const ui = doc.value;
	const ctx: Context = { doc, add, line: (field) => jsonLine(doc.text, [field]) };

	const name = requiredText(ui.name, "name", ctx);
	const version = requiredText(ui.version, "version", ctx);
	if (name !== undefined && manifest?.name !== undefined && name !== manifest.name)
		add(
			"ui.json",
			ctx.line("name"),
			"error",
			"UI_NAME_MISMATCH",
			`ui.json name '${name}' does not match plugin.json name '${manifest.name}'`,
		);
	if (version !== undefined && manifest?.version !== undefined && version !== manifest.version)
		add(
			"ui.json",
			ctx.line("version"),
			"error",
			"UI_VERSION_MISMATCH",
			`ui.json version '${version}' does not match plugin.json version '${manifest.version}'`,
		);
	if (ui.defaultLocale !== undefined && !nonEmptyString(ui.defaultLocale)) fieldInvalid("defaultLocale", ctx);

	const declaredDialogIds = new Set<string>();
	if (isArray(ui.dialogs)) {
		for (const dialog of ui.dialogs) {
			if (isRecord(dialog) && nonEmptyString(dialog.id)) declaredDialogIds.add(dialog.id);
		}
	}

	const pageIds = checkSurfaces(ui.pages, "pages", ctx, declaredDialogIds);
	const dialogIds = checkSurfaces(ui.dialogs, "dialogs", ctx, declaredDialogIds);
	checkTabs(ui.tabs, pageIds, ctx);
	checkSlots(ui.slots, pageIds, dialogIds, ctx);
	checkPreRoll(ui.playbackPreRoll, ctx);
	checkSearchProvider(ui.searchProvider, pageIds, ctx);
	checkSeasonalEventFiles(ui.seasonalEventFiles, ctx);

	if ((ui.entry !== undefined || usesTag(ui)) && !(nonEmptyString(ui.entry) && isRelativeEntry(ui.entry)))
		add(
			"ui.json",
			ctx.line("entry"),
			"error",
			"UI_ENTRY_INVALID",
			"ui.json entry must be a relative path starting with './' when a surface uses tag",
		);
}

function requiredText(value: unknown, field: string, ctx: Context): string | undefined {
	if (!nonEmptyString(value)) {
		ctx.add("ui.json", ctx.line(field), "error", "UI_FIELD_INVALID", `ui.json ${field} must be a non-empty string`);
		return undefined;
	}
	return value;
}

function fieldInvalid(field: string, ctx: Context): void {
	ctx.add("ui.json", ctx.line(field), "error", "UI_FIELD_INVALID", `ui.json ${field} must be a non-empty string`);
}

function localized(value: unknown, field: string, ctx: Context): void {
	if (!isLocalizedText(value))
		ctx.add(
			"ui.json",
			ctx.line(field.split("[")[0] ?? field),
			"error",
			"UI_FIELD_INVALID",
			`ui.json ${field} must be a string or a locale map`,
		);
}

function optionalBoolean(value: unknown, field: string, ctx: Context): void {
	if (value !== undefined && typeof value !== "boolean") fieldInvalid(field, ctx);
}

function optionalNumber(value: unknown, field: string, ctx: Context): void {
	if (value !== undefined && typeof value !== "number") fieldInvalid(field, ctx);
}

function checkSurfaces(value: unknown, kind: "pages" | "dialogs", ctx: Context, dialogIds: ReadonlySet<string>): Set<string> {
	const ids = new Set<string>();
	if (value === undefined) return ids;
	if (!isArray(value)) {
		ctx.add("ui.json", ctx.line(kind), "error", "UI_FIELD_INVALID", `ui.json ${kind} must be an array`);
		return ids;
	}

	for (let index = 0; index < value.length; index += 1) {
		const entry = value[index];
		const field = `${kind}[${index}]`;
		if (!isRecord(entry)) {
			ctx.add("ui.json", ctx.line(kind), "error", "UI_ENTRY_INVALID", `ui.json ${field} must be an object`);
			continue;
		}
		const id = entry.id;
		if (!(nonEmptyString(id) && PLUGIN_UI_ID_PATTERN.test(id))) {
			ctx.add(
				"ui.json",
				ctx.line(kind),
				"error",
				"UI_ID_INVALID",
				`ui.json ${field}.id must start alphanumeric and use letters, digits, dots, hyphens or underscores`,
			);
		} else if (ids.has(id)) {
			ctx.add("ui.json", ctx.line(kind), "error", "UI_DUPLICATE_ID", `ui.json ${kind} declares id '${id}' more than once`);
		} else {
			ids.add(id);
		}

		if (kind === "pages") {
			if (!(nonEmptyString(entry.path) && PLUGIN_UI_PAGE_PATH_PATTERN.test(entry.path)))
				ctx.add("ui.json", ctx.line(kind), "error", "UI_PAGE_PATH_INVALID", `ui.json ${field}.path must be a single URL path segment`);
			localized(entry.name, `${field}.name`, ctx);
			if (entry.nav !== undefined && entry.nav !== false && !NAV_MODES.has(display(entry.nav)))
				ctx.add("ui.json", ctx.line(kind), "error", "UI_PAGE_NAV_INVALID", `ui.json ${field}.nav must be 'user', 'admin' or false`);
		} else {
			localized(entry.title, `${field}.title`, ctx);
			if (entry.size !== undefined && (typeof entry.size !== "string" || !DIALOG_SIZES.has(entry.size)))
				ctx.add("ui.json", ctx.line(kind), "error", "UI_DIALOG_SIZE_INVALID", `ui.json ${field}.size is not a supported dialog size`);
		}
		if (entry.icon !== undefined && !nonEmptyString(entry.icon)) fieldInvalid(`${field}.icon`, ctx);
		optionalBoolean(entry.adminOnly, `${field}.adminOnly`, ctx);
		optionalNumber(entry.priority, `${field}.priority`, ctx);
		checkSurfaceDefinition(entry, field, ctx, dialogIds);
	}

	return ids;
}

function checkSurfaceDefinition(surface: Record<string, unknown>, field: string, ctx: Context, dialogIds: ReadonlySet<string>): void {
	const variants = [surface.tag !== undefined, surface.schema !== undefined, surface.schemaRef !== undefined].filter(Boolean).length;
	if (variants !== 1) {
		ctx.add(
			"ui.json",
			ctx.line(field.split("[")[0] ?? field),
			"error",
			"UI_SURFACE_SOURCE_INVALID",
			`ui.json ${field} must declare exactly one of tag, schema or schemaRef`,
		);
		return;
	}
	if (surface.tag !== undefined) checkTag(surface.tag, `${field}.tag`, ctx);
	if (surface.schemaRef !== undefined && !(nonEmptyString(surface.schemaRef) && isRelativeEntry(surface.schemaRef)))
		ctx.add(
			"ui.json",
			ctx.line(field.split("[")[0] ?? field),
			"error",
			"UI_SCHEMA_REF_INVALID",
			`ui.json ${field}.schemaRef must be a relative path starting with './'`,
		);
	if (surface.schema !== undefined)
		checkSchema(surface.schema, `${field}.schema`, {
			add: ctx.add,
			line: ctx.line(field.split("[")[0] ?? field),
			dialogIds,
		});
}

function checkTag(value: unknown, field: string, ctx: Context): void {
	if (typeof value !== "string" || !PLUGIN_UI_CUSTOM_ELEMENT_PATTERN.test(value))
		ctx.add(
			"ui.json",
			ctx.line(field.split("[")[0] ?? field),
			"error",
			"UI_TAG_INVALID",
			`ui.json ${field} must be a valid custom element tag (lowercase, hyphenated)`,
		);
}

function usesTag(ui: Record<string, unknown>): boolean {
	for (const kind of ["pages", "dialogs"] as const) {
		if (!isArray(ui[kind])) continue;
		if (ui[kind].some((entry) => isRecord(entry) && entry.tag !== undefined)) return true;
	}
	if (!isRecord(ui.slots)) return false;

	return Object.values(ui.slots).some(
		(contributions) =>
			isArray(contributions) &&
			contributions.some((entry) => isRecord(entry) && isRecord(entry.element) && entry.element.tag !== undefined),
	);
}

function checkTabs(value: unknown, pageIds: ReadonlySet<string>, ctx: Context): void {
	if (value === undefined) return;
	if (!isRecord(value)) {
		ctx.add("ui.json", ctx.line("tabs"), "error", "UI_FIELD_INVALID", "ui.json tabs must be an object");
		return;
	}
	for (const [host, contributions] of Object.entries(value)) {
		const field = `tabs.${host}`;
		if (!TAB_HOSTS.has(host)) {
			ctx.add("ui.json", ctx.line("tabs"), "error", "UI_TAB_HOST_INVALID", `ui.json ${field} is not a supported tab host`);
			continue;
		}
		if (!isArray(contributions)) {
			ctx.add("ui.json", ctx.line("tabs"), "error", "UI_FIELD_INVALID", `ui.json ${field} must be an array`);
			continue;
		}
		for (let index = 0; index < contributions.length; index += 1) {
			const tab = contributions[index];
			const itemField = `${field}[${index}]`;
			if (!isRecord(tab)) {
				ctx.add("ui.json", ctx.line("tabs"), "error", "UI_ENTRY_INVALID", `ui.json ${itemField} must be an object`);
				continue;
			}
			if (!(nonEmptyString(tab.id) && PLUGIN_UI_ID_PATTERN.test(tab.id)))
				ctx.add("ui.json", ctx.line("tabs"), "error", "UI_ID_INVALID", `ui.json ${itemField}.id is not a valid id`);
			if (tab.host !== host)
				ctx.add("ui.json", ctx.line("tabs"), "error", "UI_TAB_HOST_MISMATCH", `ui.json ${itemField}.host must match its group '${host}'`);
			localized(tab.label, `${itemField}.label`, ctx);
			checkPageReference(tab.page, `${itemField}.page`, pageIds, ctx);
			optionalBoolean(tab.adminOnly, `${itemField}.adminOnly`, ctx);
			optionalNumber(tab.priority, `${itemField}.priority`, ctx);
		}
	}
}

function checkSlots(value: unknown, pageIds: ReadonlySet<string>, dialogIds: ReadonlySet<string>, ctx: Context): void {
	if (value === undefined) return;
	if (!isRecord(value)) {
		ctx.add("ui.json", ctx.line("slots"), "error", "UI_FIELD_INVALID", "ui.json slots must be an object");
		return;
	}
	for (const [slot, contributions] of Object.entries(value)) {
		if (!SLOT_NAMES.has(slot)) {
			ctx.add("ui.json", ctx.line("slots"), "error", "UI_SLOT_INVALID", `ui.json slot '${slot}' is not a supported slot`);
			continue;
		}
		if (!isArray(contributions)) {
			ctx.add("ui.json", ctx.line("slots"), "error", "UI_FIELD_INVALID", `ui.json slots.${slot} must be an array`);
			continue;
		}
		const ids = new Set<string>();
		for (let index = 0; index < contributions.length; index += 1)
			checkSlotEntry(contributions[index], slot, index, ids, pageIds, dialogIds, ctx);
	}
}

function checkSlotEntry(
	value: unknown,
	slot: string,
	index: number,
	ids: Set<string>,
	pageIds: ReadonlySet<string>,
	dialogIds: ReadonlySet<string>,
	ctx: Context,
): void {
	const field = `slots.${slot}[${index}]`;
	const line = ctx.line("slots");
	if (!isRecord(value)) {
		ctx.add("ui.json", line, "error", "UI_ENTRY_INVALID", `ui.json ${field} must be an object`);
		return;
	}
	if (value.id !== undefined) {
		if (!(nonEmptyString(value.id) && PLUGIN_UI_ID_PATTERN.test(value.id)))
			ctx.add("ui.json", line, "error", "UI_ID_INVALID", `ui.json ${field}.id is not a valid id`);
		else if (ids.has(value.id))
			ctx.add("ui.json", line, "error", "UI_DUPLICATE_ID", `ui.json ${field} declares id '${value.id}' twice in slot '${slot}'`);
		else ids.add(value.id);
	}
	localized(value.label, `${field}.label`, ctx);
	if (value.icon !== undefined && !nonEmptyString(value.icon)) fieldInvalid(`${field}.icon`, ctx);

	const hasAction = value.action !== undefined;
	const hasElement = value.element !== undefined;
	const hasSchema = value.schema !== undefined;
	const hasSchemaRef = value.schemaRef !== undefined;
	if ([hasAction, hasElement, hasSchema, hasSchemaRef].filter(Boolean).length !== 1) {
		ctx.add(
			"ui.json",
			line,
			"error",
			"UI_SLOT_ENTRY_INVALID",
			`ui.json ${field} must declare exactly one of action, element, schema or schemaRef`,
		);
		return;
	}
	if (hasAction && slot === "dashboard-section") {
		ctx.add("ui.json", line, "error", "UI_DASHBOARD_ELEMENT_REQUIRED", `ui.json ${field} must declare a surface instead of an action`);
		return;
	}
	if (hasElement) {
		if (!isRecord(value.element) || typeof value.element.tag !== "string") {
			ctx.add(
				"ui.json",
				line,
				"error",
				"UI_TAG_INVALID",
				`ui.json ${field}.element.tag must be a valid custom element tag (lowercase, hyphenated)`,
			);
			return;
		}
		checkTag(value.element.tag, `${field}.element.tag`, ctx);
	} else if (hasAction) {
		checkSlotAction(value.action, `${field}.action`, pageIds, dialogIds, ctx);
	} else if (hasSchema) {
		checkSchema(value.schema, `${field}.schema`, { add: ctx.add, line, dialogIds });
	} else if (hasSchemaRef && !(nonEmptyString(value.schemaRef) && isRelativeEntry(value.schemaRef))) {
		ctx.add("ui.json", line, "error", "UI_SCHEMA_REF_INVALID", `ui.json ${field}.schemaRef must be a relative path starting with './'`);
	}
	optionalBoolean(value.adminOnly, `${field}.adminOnly`, ctx);
	optionalBoolean(value.iconOnly, `${field}.iconOnly`, ctx);
	optionalNumber(value.priority, `${field}.priority`, ctx);
}

function checkSlotAction(action: unknown, field: string, pageIds: ReadonlySet<string>, dialogIds: ReadonlySet<string>, ctx: Context): void {
	const line = ctx.line("slots");
	if (!isRecord(action) || typeof action.type !== "string") {
		ctx.add("ui.json", line, "error", "UI_ACTION_INVALID", `ui.json ${field} must declare a type`);
		return;
	}
	switch (action.type) {
		case "page":
			checkPageReference(action.page, `${field}.page`, pageIds, ctx);
			break;
		case "dialog":
			checkDialogReference(action.dialog, `${field}.dialog`, dialogIds, ctx);
			break;
		case "navigate":
		case "external":
			if (!isSafeHref(action.href))
				ctx.add(
					"ui.json",
					line,
					"error",
					"UI_HREF_INVALID",
					`ui.json ${field}.href must be an absolute http(s) URL or a site-relative path`,
				);
			break;
		default:
			ctx.add("ui.json", line, "error", "UI_ACTION_INVALID", `ui.json ${field}.type '${action.type}' is not supported`);
	}
}

function checkPageReference(value: unknown, field: string, pageIds: ReadonlySet<string>, ctx: Context): void {
	if (!nonEmptyString(value)) {
		ctx.add("ui.json", ctx.line(field.split("[")[0] ?? field), "error", "UI_PAGE_UNKNOWN", `ui.json ${field} must name a page`);
		return;
	}
	if (!pageIds.has(value))
		ctx.add(
			"ui.json",
			ctx.line(field.split("[")[0] ?? field),
			"error",
			"UI_PAGE_UNKNOWN",
			`ui.json ${field} references unknown page '${value}'`,
		);
}

function checkDialogReference(value: unknown, field: string, dialogIds: ReadonlySet<string>, ctx: Context): void {
	if (!nonEmptyString(value)) {
		ctx.add("ui.json", ctx.line(field.split("[")[0] ?? field), "error", "UI_DIALOG_UNKNOWN", `ui.json ${field} must name a dialog`);
		return;
	}
	if (!dialogIds.has(value))
		ctx.add(
			"ui.json",
			ctx.line(field.split("[")[0] ?? field),
			"error",
			"UI_DIALOG_UNKNOWN",
			`ui.json ${field} references unknown dialog '${value}'`,
		);
}

/**
 * Seasonal event files are staged into the plugin zip by path (`build-catalog`);
 * a traversal entry would pull files from outside the plugin directory into the
 * package, so each one must be a confined plugin subpath.
 */
function checkSeasonalEventFiles(value: unknown, ctx: Context): void {
	if (value === undefined) return;
	if (!isArray(value)) {
		ctx.add(
			"ui.json",
			ctx.line("seasonalEventFiles"),
			"error",
			"UI_SEASONAL_EVENT_FILE_INVALID",
			"ui.json seasonalEventFiles must be an array",
		);
		return;
	}
	for (let index = 0; index < value.length; index += 1) {
		const file: unknown = value[index];
		if (!(isPluginSubPath(file) && !file.startsWith("/")))
			ctx.add(
				"ui.json",
				ctx.line("seasonalEventFiles"),
				"error",
				"UI_SEASONAL_EVENT_FILE_INVALID",
				`ui.json seasonalEventFiles[${index}] must be a plugin-relative path without traversal`,
			);
	}
}

function checkPreRoll(value: unknown, ctx: Context): void {
	if (value === undefined) return;
	if (!(isRecord(value) && nonEmptyString(value.endpoint)))
		ctx.add(
			"ui.json",
			ctx.line("playbackPreRoll"),
			"error",
			"UI_FIELD_INVALID",
			"ui.json playbackPreRoll.endpoint must be a non-empty string",
		);
}

function checkSearchProvider(value: unknown, pageIds: ReadonlySet<string>, ctx: Context): void {
	if (value === undefined) return;
	if (!isRecord(value)) {
		ctx.add("ui.json", ctx.line("searchProvider"), "error", "UI_FIELD_INVALID", "ui.json searchProvider must be an object");
		return;
	}
	if (!nonEmptyString(value.endpoint))
		ctx.add(
			"ui.json",
			ctx.line("searchProvider"),
			"error",
			"UI_FIELD_INVALID",
			"ui.json searchProvider.endpoint must be a non-empty string",
		);
	if (value.requestEndpoint !== undefined && !nonEmptyString(value.requestEndpoint))
		ctx.add(
			"ui.json",
			ctx.line("searchProvider"),
			"error",
			"UI_FIELD_INVALID",
			"ui.json searchProvider.requestEndpoint must be a non-empty string",
		);
	if (value.itemPage !== undefined) checkPageReference(value.itemPage, "searchProvider.itemPage", pageIds, ctx);
}
