/** Common-shape checks for declarative UI schemas. The server validator remains authoritative. */
import {
	PLUGIN_SCHEMA_ACTION_TYPES,
	PLUGIN_SCHEMA_CONDITION_OPS,
	PLUGIN_SCHEMA_FIELD_INPUTS,
	PLUGIN_SCHEMA_NODE_TYPES,
} from "@reelvault/sdk/plugin";

import {
	type AddDiagnostic,
	display,
	isArray,
	isLocalizedText,
	isPluginSubPath,
	isRecord,
	isSafeHref,
	nonEmptyString,
	stringList,
} from "./common";

const NODE_TYPES: ReadonlySet<string> = new Set<string>(PLUGIN_SCHEMA_NODE_TYPES);
const FIELD_INPUTS: ReadonlySet<string> = new Set<string>(PLUGIN_SCHEMA_FIELD_INPUTS);
const ACTION_TYPES: ReadonlySet<string> = new Set<string>(PLUGIN_SCHEMA_ACTION_TYPES);
const CONDITION_OPS: ReadonlySet<string> = new Set<string>(PLUGIN_SCHEMA_CONDITION_OPS);
const TOAST_LEVELS: ReadonlySet<string> = new Set(["success", "error", "info"]);

export interface SchemaContext {
	readonly add: AddDiagnostic;
	readonly line: number;
	readonly dialogIds: ReadonlySet<string>;
}

export function checkSchema(value: unknown, field: string, ctx: SchemaContext): void {
	if (!isRecord(value)) {
		report(ctx, "UI_SCHEMA_INVALID", `${field} must be an object`);
		return;
	}

	if (value.data !== undefined) {
		if (!isRecord(value.data)) {
			report(ctx, "UI_SCHEMA_INVALID", `${field}.data must be an object`);
		} else {
			for (const [name, source] of Object.entries(value.data)) {
				if (!(isRecord(source) && isPluginSubPath(source.path)))
					report(ctx, "UI_SCHEMA_PATH_INVALID", `${field}.data.${name}.path must be a relative plugin path without traversal or query`);
			}
		}
	}

	if (value.onMount !== undefined) checkActions(value.onMount, `${field}.onMount`, ctx);
	if (value.body === undefined) report(ctx, "UI_SCHEMA_INVALID", `${field}.body must be an array of schema nodes`);
	else checkNodes(value.body, `${field}.body`, ctx);
}

function report(ctx: SchemaContext, code: string, message: string): void {
	ctx.add("ui.json", ctx.line, "error", code, message);
}

function checkActions(value: unknown, field: string, ctx: SchemaContext): void {
	if (!isArray(value)) {
		report(ctx, "UI_SCHEMA_INVALID", `${field} must be an array of actions`);
		return;
	}
	for (let index = 0; index < value.length; index += 1) checkAction(value[index], `${field}[${index}]`, ctx);
}

function checkAction(action: unknown, field: string, ctx: SchemaContext): void {
	if (!isRecord(action)) {
		report(ctx, "UI_SCHEMA_ACTION_INVALID", `${field}.type '${display(action)}' is not a supported schema action`);
		return;
	}
	const type = action.type;
	if (!(nonEmptyString(type) && ACTION_TYPES.has(type))) {
		report(ctx, "UI_SCHEMA_ACTION_INVALID", `${field}.type '${display(type)}' is not a supported schema action`);
		return;
	}

	switch (action.type) {
		case "submit":
		case "call":
		case "delete":
			if (!isPluginSubPath(action.path))
				report(ctx, "UI_SCHEMA_PATH_INVALID", `${field}.path must be a relative plugin path without traversal or query`);
			checkStringArray(action.refresh, `${field}.refresh`, ctx);
			break;
		case "navigate":
			if (!isSafeHref(action.to)) report(ctx, "UI_HREF_INVALID", `${field}.to must be an absolute http(s) URL or a site-relative path`);
			break;
		case "openDialog":
			if (!nonEmptyString(action.dialog)) report(ctx, "UI_SCHEMA_ACTION_INVALID", `${field}.dialog must name a dialog`);
			else if (!ctx.dialogIds.has(action.dialog)) report(ctx, "UI_DIALOG_UNKNOWN", `${field} references unknown dialog '${action.dialog}'`);
			break;
		case "toast":
			if (typeof action.level !== "string" || !TOAST_LEVELS.has(action.level))
				report(ctx, "UI_SCHEMA_ACTION_INVALID", `${field}.level must be success, error or info`);
			if (!isLocalizedText(action.message)) report(ctx, "UI_SCHEMA_ACTION_INVALID", `${field}.message must be a string or a locale map`);
			break;
		case "refresh":
			checkStringArray(action.sources, `${field}.sources`, ctx);
			break;
		case "close":
			break;
		default:
			report(ctx, "UI_SCHEMA_ACTION_INVALID", `${field}.type is not a supported schema action`);
	}
}

function checkStringArray(value: unknown, field: string, ctx: SchemaContext): void {
	if (value !== undefined && !stringList(value)) report(ctx, "UI_SCHEMA_INVALID", `${field} must be an array of non-empty strings`);
}

function checkNodes(value: unknown, field: string, ctx: SchemaContext): void {
	if (!isArray(value)) {
		report(ctx, "UI_SCHEMA_INVALID", `${field} must be an array of schema nodes`);
		return;
	}
	for (let index = 0; index < value.length; index += 1) checkNode(value[index], `${field}[${index}]`, ctx);
}

function checkNode(node: unknown, field: string, ctx: SchemaContext): void {
	if (!(isRecord(node) && nonEmptyString(node.type))) {
		report(ctx, "UI_SCHEMA_NODE_INVALID", `${field} must declare a supported node type`);
		return;
	}
	if (!NODE_TYPES.has(node.type)) {
		report(ctx, "UI_SCHEMA_NODE_INVALID", `${field}.type '${node.type}' is not a supported schema node`);
		return;
	}

	switch (node.type) {
		case "field":
			checkField(node, field, ctx);
			break;
		case "stack":
		case "row":
		case "grid":
		case "card":
		case "section":
			checkNodes(node.children, `${field}.children`, ctx);
			break;
		case "tabs":
			checkTabs(node.tabs, `${field}.tabs`, ctx);
			break;
		case "heading":
		case "text":
		case "code":
		case "badge":
			if (!isLocalizedText(node.text)) report(ctx, "UI_SCHEMA_NODE_INVALID", `${field}.text must be a string or a locale map`);
			break;
		case "alert":
			checkOptionalLocalized(node.title, `${field}.title`, ctx);
			checkOptionalLocalized(node.description, `${field}.description`, ctx);
			break;
		case "button":
			if (!isLocalizedText(node.label)) report(ctx, "UI_SCHEMA_NODE_INVALID", `${field}.label must be a string or a locale map`);
			checkAction(node.action, `${field}.action`, ctx);
			checkOptionalCondition(node.disabledIf, `${field}.disabledIf`, ctx);
			checkOptionalCondition(node.hiddenIf, `${field}.hiddenIf`, ctx);
			break;
		case "stats":
			checkStats(node.items, `${field}.items`, ctx);
			break;
		case "table":
			if (!nonEmptyString(node.source)) report(ctx, "UI_SCHEMA_NODE_INVALID", `${field}.source must name a data source`);
			checkColumns(node.columns, `${field}.columns`, ctx);
			if (node.rowActions !== undefined) checkNodes(node.rowActions, `${field}.rowActions`, ctx);
			break;
		case "list":
		case "foreach":
			if (!nonEmptyString(node.source)) report(ctx, "UI_SCHEMA_NODE_INVALID", `${field}.source must name a data source`);
			checkNodes(node.item, `${field}.item`, ctx);
			break;
		case "embed":
			if (!isSafeHref(node.src)) report(ctx, "UI_HREF_INVALID", `${field}.src must be an absolute http(s) URL or a site-relative path`);
			break;
		case "if":
			if (node.condition === undefined) report(ctx, "UI_SCHEMA_CONDITION_INVALID", `${field}.condition is required`);
			checkOptionalCondition(node.condition, `${field}.condition`, ctx);
			checkNodes(node.content, `${field}.content`, ctx);
			if (node.otherwise !== undefined) checkNodes(node.otherwise, `${field}.otherwise`, ctx);
			break;
		case "separator":
		case "empty":
			break;
		default:
			report(ctx, "UI_SCHEMA_NODE_INVALID", `${field}.type is not a supported schema node`);
	}
}

function checkField(node: Record<string, unknown>, field: string, ctx: SchemaContext): void {
	if (!nonEmptyString(node.name)) report(ctx, "UI_SCHEMA_FIELD_INVALID", `${field}.name must be a non-empty string`);
	if (!(nonEmptyString(node.input) && FIELD_INPUTS.has(node.input)))
		report(ctx, "UI_SCHEMA_FIELD_INVALID", `${field}.input '${String(node.input)}' is not a supported field input`);
	if (!isLocalizedText(node.label)) report(ctx, "UI_SCHEMA_FIELD_INVALID", `${field}.label must be a string or a locale map`);
	checkOptionalCondition(node.hiddenIf, `${field}.hiddenIf`, ctx);
}

function checkTabs(value: unknown, field: string, ctx: SchemaContext): void {
	if (!isArray(value)) {
		report(ctx, "UI_SCHEMA_INVALID", `${field} must be an array of tabs`);
		return;
	}
	for (let index = 0; index < value.length; index += 1) {
		const tab = value[index];
		if (!isRecord(tab)) {
			report(ctx, "UI_SCHEMA_INVALID", `${field}[${index}] must be an object`);
			continue;
		}
		if (!isLocalizedText(tab.label)) report(ctx, "UI_SCHEMA_INVALID", `${field}[${index}].label must be a string or a locale map`);
		checkNodes(tab.children, `${field}[${index}].children`, ctx);
	}
}

function checkStats(value: unknown, field: string, ctx: SchemaContext): void {
	if (!isArray(value)) {
		report(ctx, "UI_SCHEMA_INVALID", `${field} must be an array of stats items`);
		return;
	}
	for (let index = 0; index < value.length; index += 1) {
		const item = value[index];
		if (!(isRecord(item) && isLocalizedText(item.label) && nonEmptyString(item.value)))
			report(ctx, "UI_SCHEMA_INVALID", `${field}[${index}] needs a label and a value`);
	}
}

function checkColumns(value: unknown, field: string, ctx: SchemaContext): void {
	if (!isArray(value)) {
		report(ctx, "UI_SCHEMA_INVALID", `${field} must be an array of columns`);
		return;
	}
	for (let index = 0; index < value.length; index += 1) {
		const column = value[index];
		if (!(isRecord(column) && isLocalizedText(column.label) && nonEmptyString(column.value)))
			report(ctx, "UI_SCHEMA_INVALID", `${field}[${index}] needs a label and a value`);
	}
}

function checkOptionalLocalized(value: unknown, field: string, ctx: SchemaContext): void {
	if (value !== undefined && !isLocalizedText(value)) report(ctx, "UI_SCHEMA_INVALID", `${field} must be a string or a locale map`);
}

function checkOptionalCondition(value: unknown, field: string, ctx: SchemaContext): void {
	if (value === undefined) return;
	if (!(isRecord(value) && nonEmptyString(value.left))) {
		report(ctx, "UI_SCHEMA_CONDITION_INVALID", `${field} needs a non-empty left expression`);
		return;
	}
	if (!(nonEmptyString(value.op) && CONDITION_OPS.has(value.op)))
		report(ctx, "UI_SCHEMA_CONDITION_INVALID", `${field}.op '${String(value.op)}' is not a supported condition operator`);
}
