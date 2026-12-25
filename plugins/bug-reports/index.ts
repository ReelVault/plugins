import { definePlugin, type PluginHttpResponse, t } from "@reelvault/sdk/plugin";

import { config } from "./config";
import {
	ReportConflictError,
	ReportNotFoundError,
	ReportPermissionError,
	ReportsManager,
	ReportTooLargeError,
} from "./src/reports-manager";
import type {
	BugReportCategory,
	BugReportDeviceInfo,
	BugReportSeverity,
	BugReportStatus,
	CreateBugReportInput,
	UpdateBugReportInput,
} from "./types";

/** Custom plugin error codes are accepted on the wire but not in the SDK's catalogued ErrorCode union. */
function failWithCode(
	status: number,
	code: string,
	params?: Readonly<Record<string, string | number | boolean | null | undefined>>,
): PluginHttpResponse {
	const defined = params ? Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined)) : undefined;
	return {
		status,
		body: {
			type: "about:blank",
			status,
			statusCode: status,
			code,
			...(defined && Object.keys(defined).length > 0 ? { params: defined } : {}),
		},
	};
}

/** Free-text caps at parse time: past these the stored value would breach the host's 64 KiB limit (HTTP 500) instead of a clean 400. Description is tighter because a report also keeps up to 16k log characters. The manager additionally measures the assembled record's bytes before writing, since every field at its cap in multi-byte text can still sum past the limit. */
const MAX_TITLE_CHARS = 500;
const MAX_TEXT_CHARS = 2_000;
const MAX_URL_CHARS = 2_048;
const MAX_MEDIA_ID_CHARS = 256;
const MAX_DEVICE_INFO_CHARS = 512;
/** Route ids become storage keys (`bug_report_<id>`): the host caps keys at 128 chars with a restricted charset, so an id outside this shape is a client error (400), not a storage failure (500). Generated ids are UUIDs; the shape also admits the shorter ids earlier versions stored. */
const MAX_ROUTE_ID_CHARS = 100;
const ROUTE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function isValidRouteId(id: string | undefined): id is string {
	return id !== undefined && id.length <= MAX_ROUTE_ID_CHARS && ROUTE_ID_PATTERN.test(id);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBugReportStatus(value: unknown): value is BugReportStatus {
	return value === "open" || value === "in_progress" || value === "resolved" || value === "closed" || value === "rejected";
}

function isBugReportCategory(value: unknown): value is BugReportCategory {
	return (
		value === "playback" ||
		value === "metadata" ||
		value === "subtitles" ||
		value === "ui" ||
		value === "performance" ||
		value === "general" ||
		value === "other"
	);
}

function isBugReportSeverity(value: unknown): value is BugReportSeverity {
	return value === "low" || value === "medium" || value === "high" || value === "critical";
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
	const value = record[key];
	return typeof value === "string" && value !== "" ? value : undefined;
}

function nonEmpty(value: string | undefined): string | undefined {
	return value === "" ? undefined : value;
}

function parseStatusFilter(value: string | undefined): BugReportStatus | "all" | undefined {
	if (value === "all") return "all";
	return isBugReportStatus(value) ? value : undefined;
}

function parseCategoryFilter(value: string | undefined): BugReportCategory | "all" | undefined {
	if (value === "all") return "all";
	return isBugReportCategory(value) ? value : undefined;
}

function parseSeverityFilter(value: string | undefined): BugReportSeverity | "all" | undefined {
	if (value === "all") return "all";
	return isBugReportSeverity(value) ? value : undefined;
}

/** A parsed value, or the message naming the first field that was refused. */
type ParseResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string };

/** An over-cap device field refuses the whole submission with 400, like the other free-text fields. */
function parseDeviceInfo(value: unknown): ParseResult<BugReportDeviceInfo | undefined> {
	if (!isRecord(value)) return { ok: true, value: undefined };
	const info: BugReportDeviceInfo = {};
	for (const key of ["browser", "os", "screenResolution", "language", "userAgent"] as const) {
		const field = value[key];
		if (typeof field === "string") {
			if (field.length > MAX_DEVICE_INFO_CHARS) {
				return { ok: false, message: `The 'deviceInfo.${key}' field must be at most ${MAX_DEVICE_INFO_CHARS} characters.` };
			}
			info[key] = field;
		}
	}
	return { ok: true, value: info };
}

function parseCreateBugReportInput(body: unknown): ParseResult<CreateBugReportInput> {
	if (!isRecord(body)) return { ok: false, message: "The request body must be a JSON object." };

	const title = typeof body.title === "string" ? body.title.trim() : "";
	if (!title) return { ok: false, message: "The 'title' field is required." };
	if (title.length > MAX_TITLE_CHARS) {
		return { ok: false, message: `The 'title' field must be at most ${MAX_TITLE_CHARS} characters.` };
	}
	if (typeof body.description === "string" && body.description.length > MAX_TEXT_CHARS) {
		return { ok: false, message: `The 'description' field must be at most ${MAX_TEXT_CHARS} characters.` };
	}
	if (typeof body.pageUrl === "string" && body.pageUrl.length > MAX_URL_CHARS) {
		return { ok: false, message: `The 'pageUrl' field must be at most ${MAX_URL_CHARS} characters.` };
	}
	if (typeof body.mediaId === "string" && body.mediaId.length > MAX_MEDIA_ID_CHARS) {
		return { ok: false, message: `The 'mediaId' field must be at most ${MAX_MEDIA_ID_CHARS} characters.` };
	}
	if (typeof body.mediaTitle === "string" && body.mediaTitle.length > MAX_TITLE_CHARS) {
		return { ok: false, message: `The 'mediaTitle' field must be at most ${MAX_TITLE_CHARS} characters.` };
	}

	const description = optionalString(body, "description");
	const category = isBugReportCategory(body.category) ? body.category : undefined;
	const severity = isBugReportSeverity(body.severity) ? body.severity : undefined;
	const pageUrl = optionalString(body, "pageUrl");
	const mediaId = optionalString(body, "mediaId");
	const mediaTitle = optionalString(body, "mediaTitle");
	const logs = optionalString(body, "logs");
	const deviceInfo = parseDeviceInfo(body.deviceInfo);
	// Logs need no parse cap: the manager already keeps only their newest characters.
	if (!deviceInfo.ok) return deviceInfo;

	return {
		ok: true,
		value: {
			title,
			...(description !== undefined ? { description } : {}),
			...(category !== undefined ? { category } : {}),
			...(severity !== undefined ? { severity } : {}),
			...(pageUrl !== undefined ? { pageUrl } : {}),
			...(mediaId !== undefined ? { mediaId } : {}),
			...(mediaTitle !== undefined ? { mediaTitle } : {}),
			...(logs !== undefined ? { logs } : {}),
			...(deviceInfo.value !== undefined ? { deviceInfo: deviceInfo.value } : {}),
		},
	};
}

function parseUpdateBugReportInput(body: unknown): UpdateBugReportInput | null {
	if (!isRecord(body)) return null;

	if (typeof body.adminNotes === "string" && body.adminNotes.length > MAX_TEXT_CHARS) return null;

	const update: UpdateBugReportInput = {};
	if (isBugReportStatus(body.status)) update.status = body.status;
	if (isBugReportSeverity(body.severity)) update.severity = body.severity;
	if (typeof body.adminNotes === "string") update.adminNotes = body.adminNotes;
	return update;
}

const BugReportStatusSchema = t.Union([
	t.Literal("open"),
	t.Literal("in_progress"),
	t.Literal("resolved"),
	t.Literal("closed"),
	t.Literal("rejected"),
]);
const BugReportCategorySchema = t.Union([
	t.Literal("playback"),
	t.Literal("metadata"),
	t.Literal("subtitles"),
	t.Literal("ui"),
	t.Literal("performance"),
	t.Literal("general"),
	t.Literal("other"),
]);
const BugReportSeveritySchema = t.Union([t.Literal("low"), t.Literal("medium"), t.Literal("high"), t.Literal("critical")]);
const DeviceInfoBodySchema = t.Object({
	browser: t.Optional(t.String({ maxLength: MAX_DEVICE_INFO_CHARS })),
	os: t.Optional(t.String({ maxLength: MAX_DEVICE_INFO_CHARS })),
	screenResolution: t.Optional(t.String({ maxLength: MAX_DEVICE_INFO_CHARS })),
	language: t.Optional(t.String({ maxLength: MAX_DEVICE_INFO_CHARS })),
	userAgent: t.Optional(t.String({ maxLength: MAX_DEVICE_INFO_CHARS })),
});
const ListReportsQuerySchema = t.Object({
	scope: t.Optional(t.Union([t.Literal("me"), t.Literal("all")])),
	status: t.Optional(
		t.Union([
			t.Literal("open"),
			t.Literal("in_progress"),
			t.Literal("resolved"),
			t.Literal("closed"),
			t.Literal("rejected"),
			t.Literal("all"),
		]),
	),
	category: t.Optional(
		t.Union([
			t.Literal("playback"),
			t.Literal("metadata"),
			t.Literal("subtitles"),
			t.Literal("ui"),
			t.Literal("performance"),
			t.Literal("general"),
			t.Literal("other"),
			t.Literal("all"),
		]),
	),
	severity: t.Optional(t.Union([t.Literal("low"), t.Literal("medium"), t.Literal("high"), t.Literal("critical"), t.Literal("all")])),
	search: t.Optional(t.String({ maxLength: MAX_TITLE_CHARS })),
});
const ReportIdParamsSchema = t.Object({
	id: t.String({ maxLength: MAX_ROUTE_ID_CHARS, pattern: ROUTE_ID_PATTERN.source }),
});
const CreateReportBodySchema = t.Object({
	title: t.String({ minLength: 1, maxLength: MAX_TITLE_CHARS }),
	description: t.Optional(t.String({ maxLength: MAX_TEXT_CHARS })),
	category: t.Optional(BugReportCategorySchema),
	severity: t.Optional(BugReportSeveritySchema),
	pageUrl: t.Optional(t.String({ maxLength: MAX_URL_CHARS })),
	mediaId: t.Optional(t.String({ maxLength: MAX_MEDIA_ID_CHARS })),
	mediaTitle: t.Optional(t.String({ maxLength: MAX_TITLE_CHARS })),
	deviceInfo: t.Optional(DeviceInfoBodySchema),
	// Logs stay uncapped here: the manager keeps only their newest characters.
	logs: t.Optional(t.String()),
});
const UpdateReportBodySchema = t.Object({
	status: t.Optional(BugReportStatusSchema),
	severity: t.Optional(BugReportSeveritySchema),
	adminNotes: t.Optional(t.String({ maxLength: MAX_TEXT_CHARS })),
});

export default definePlugin(config, {
	async setup(host) {
		const manager = new ReportsManager(host, host.config);

		host.logger.info("Bug Reports plugin initialized", {
			notifyAdminsOnReport: host.config.notifyAdminsOnReport,
			maxActiveReportsPerUser: host.config.maxActiveReportsPerUser,
			retentionDays: host.config.retentionDays,
		});

		// 1. Scheduled job for periodically cleaning up old reports
		await host.jobs.register({
			title: "Bug Reports cleanup",
			description: "Deletes expired, closed, resolved and rejected bug reports according to the retention window.",
			triggers: [{ type: "interval", intervalMinutes: 1440 }],
			handler: async () => {
				const cleaned = await manager.cleanupOldReports();
				host.logger.info("Bug reports cleanup completed", { cleaned });
				return cleaned > 0 ? `Cleaned ${cleaned} bug reports` : "No bug reports needed cleanup";
			},
		});

		// 2. HTTP route: GET /reports - list reports
		await host.routes.register({
			method: "GET",
			path: "/reports",
			access: "user",
			query: ListReportsQuerySchema,
			handler: async ({ query, user }) => {
				const status = parseStatusFilter(query.status);
				const category = parseCategoryFilter(query.category);
				const severity = parseSeverityFilter(query.severity);
				const search = nonEmpty(query.search);

				// If the user asked for their own only, or is not an admin
				const isUserScope = query.scope !== "all" || user.role !== "admin";
				const userId = isUserScope ? user.id : undefined;

				const reports = await manager.listReports({
					userId,
					status,
					category,
					severity,
					search,
				});

				return {
					body: {
						reports,
						total: reports.length,
					},
				};
			},
		});

		// 3. HTTP route: GET /reports/summary - report statistics and aggregations
		await host.routes.register({
			method: "GET",
			path: "/reports/summary",
			access: "admin",
			handler: async () => {
				const summary = await manager.getSummary();
				return {
					body: summary,
				};
			},
		});

		// 4. HTTP route: GET /reports/item/:id - fetch a single report
		await host.routes.register({
			method: "GET",
			path: "/reports/item/:id",
			access: "user",
			params: ReportIdParamsSchema,
			handler: async ({ params, user }) => {
				const id = params.id;
				if (!isValidRouteId(id)) {
					return failWithCode(400, "bug_reports.id_required");
				}

				const report = await manager.getReportById(id);
				if (!report) {
					return failWithCode(404, "bug_reports.not_found");
				}

				const isAdmin = user.role === "admin";
				if (!isAdmin && report.reportedBy.userId !== user.id) {
					return failWithCode(403, "bug_reports.forbidden");
				}

				return {
					body: {
						report,
					},
				};
			},
		});

		// 5. HTTP route: POST /reports - submit a new bug
		await host.routes.register({
			method: "POST",
			path: "/reports",
			access: "user",
			body: CreateReportBodySchema,
			handler: async ({ body, user }) => {
				const parsed = parseCreateBugReportInput(body);
				if (!parsed.ok) {
					return {
						status: 400,
						body: { code: "bug_reports.invalid_report", error: parsed.message },
					};
				}
				const input = parsed.value;

				const userId = user.id;
				const profileId = user.profileId;
				const userRole = user.role;

				try {
					const report = await manager.createReport(input, {
						userId,
						profileId,
						role: userRole,
					});

					// In-app notification when enabled
					if (host.config.notifyAdminsOnReport) {
						try {
							await host.notifications.createForAdmins({
								type: "bug-report",
								title: `New bug report: ${report.title}`,
								message: `Category: ${report.category}, Priority: ${report.severity}`,
								data: { reportId: report.id },
							});
						} catch {
							host.logger.warn("Could not dispatch notification for bug report", { reportId: report.id });
						}
					}

					return {
						status: 201,
						body: {
							success: true,
							report,
						},
					};
				} catch (err: unknown) {
					if (err instanceof ReportConflictError) {
						return { status: 409, body: { code: err.code, error: err.message } };
					}
					if (err instanceof ReportTooLargeError) {
						return { status: 400, body: { code: "bug_reports.invalid_report", error: "The report is too large to store." } };
					}

					host.logger.error("Failed to create the bug report", err, { userId });
					return { status: 500, body: { code: "bug_reports.create_failed", error: "Failed to create the report." } };
				}
			},
		});

		// 6. HTTP route: PATCH /reports/:id - update status and notes (admin)
		await host.routes.register({
			method: "PATCH",
			path: "/reports/:id",
			access: "admin",
			params: ReportIdParamsSchema,
			body: UpdateReportBodySchema,
			handler: async ({ params, body }) => {
				const id = params.id;
				const payload = parseUpdateBugReportInput(body);

				if (!isValidRouteId(id)) {
					return failWithCode(400, "bug_reports.id_required");
				}

				if (!payload) {
					return failWithCode(400, "bug_reports.invalid_update");
				}

				try {
					const updated = await manager.updateReport(id, payload);
					return {
						body: {
							success: true,
							report: updated,
						},
					};
				} catch (err: unknown) {
					if (err instanceof ReportNotFoundError) return failWithCode(404, "bug_reports.not_found");
					if (err instanceof ReportTooLargeError) {
						return { status: 400, body: { code: "bug_reports.invalid_report", error: "The report is too large to store." } };
					}

					throw err;
				}
			},
		});

		// 7. HTTP route: DELETE /reports/:id - delete a report
		await host.routes.register({
			method: "DELETE",
			path: "/reports/:id",
			access: "user",
			params: ReportIdParamsSchema,
			handler: async ({ params, user }) => {
				const id = params.id;
				if (!isValidRouteId(id)) {
					return failWithCode(400, "bug_reports.id_required");
				}

				const isAdmin = user.role === "admin";
				const userId = user.id;

				try {
					await manager.deleteReport(id, userId, isAdmin);
					return {
						body: {
							success: true,
							message: "The report was deleted.",
						},
					};
				} catch (err: unknown) {
					if (err instanceof ReportNotFoundError) return failWithCode(404, "bug_reports.not_found");
					if (err instanceof ReportPermissionError) return failWithCode(403, "bug_reports.forbidden");

					throw err;
				}
			},
		});
	},
});
