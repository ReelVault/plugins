import type { PluginHost, PluginStorage } from "@reelvault/sdk/plugin";

import type { BugReportsConfig } from "../config";
import type {
	BugReport,
	BugReportCategory,
	BugReportSeverity,
	BugReportStatus,
	BugReportUser,
	CreateBugReportInput,
	ReportsSummary,
	UpdateBugReportInput,
} from "../types";

/** One key per report, so no single stored value grows with the number of reports. */
const REPORT_KEY_PREFIX = "bug_report_";
/** The ids of every stored report. It is one value, so it is capped at MAX_STORED_REPORTS. */
const INDEX_KEY = "bug_reports_index";
/** Where earlier versions kept every report in one value; moved to per-report keys on first use. */
const LEGACY_LIST_KEY = "bug_reports_list";
/** ~1500 report ids stay under the 64 KiB value limit of the index. */
const MAX_STORED_REPORTS = 1_500;
/**
 * Newest log characters kept per report. The slice alone does not bound the
 * assembled record — every other field can also sit at its parse cap, at up to
 * 3 bytes per UTF-8 character, summing past the host's 64 KiB value limit — so
 * writes also measure the serialized record ({@link MAX_STORED_VALUE_BYTES}).
 */
const MAX_LOG_CHARS = 16_000;
/** The host's per-value storage limit; an assembled record past it is refused before writing instead of failing in storage. */
const MAX_STORED_VALUE_BYTES = 64 * 1024;
/** Reports read per round of storage calls. */
const READ_BATCH_SIZE = 20;

/** The report conflicts with the active-report limit or the storage cap. */
export class ReportConflictError extends Error {
	readonly code = "bug_reports.conflict";
}

/** The report id does not match any stored report. */
export class ReportNotFoundError extends Error {}

/** The caller may not act on this report. */
export class ReportPermissionError extends Error {}

/** The assembled report would exceed the host's per-value storage limit. */
export class ReportTooLargeError extends Error {}

/** The host surface the reports need: keyed storage (including key listing, to rebuild a corrupt index) and the logger. */
export interface ReportsHost {
	storage: Pick<PluginStorage, "get" | "set" | "update" | "delete" | "list">;
	logger: PluginHost["logger"];
}

export class ReportsManager {
	private readonly host: ReportsHost;
	private readonly config: BugReportsConfig;
	private migration?: Promise<void>;
	/** Writes run one after another, so the active-report limit is checked against the state it changes. */
	private writeQueue: Promise<unknown> = Promise.resolve();

	constructor(host: ReportsHost, config: BugReportsConfig) {
		this.host = host;
		this.config = config;
	}

	async getAllReports(): Promise<BugReport[]> {
		return await this.readReports(await this.readIndex());
	}

	async getReportById(id: string): Promise<BugReport | null> {
		await this.ensureMigrated();
		return (await this.readReport(id)) ?? null;
	}

	async listReports(filters?: {
		userId?: string;
		status?: BugReportStatus | "all";
		category?: BugReportCategory | "all";
		severity?: BugReportSeverity | "all";
		search?: string;
	}): Promise<BugReport[]> {
		let all = await this.getAllReports();

		if (filters?.userId) {
			all = all.filter((r) => r.reportedBy.userId === filters.userId);
		}
		if (filters?.status && filters.status !== "all") {
			all = all.filter((r) => r.status === filters.status);
		}
		if (filters?.category && filters.category !== "all") {
			all = all.filter((r) => r.category === filters.category);
		}
		if (filters?.severity && filters.severity !== "all") {
			all = all.filter((r) => r.severity === filters.severity);
		}
		if (filters?.search && filters.search.trim().length > 0) {
			const q = filters.search.toLowerCase().trim();
			all = all.filter(
				(r) =>
					r.title.toLowerCase().includes(q) ||
					r.description.toLowerCase().includes(q) ||
					(r.mediaTitle?.toLowerCase().includes(q) ?? false) ||
					(r.pageUrl?.toLowerCase().includes(q) ?? false),
			);
		}

		return all.toSorted((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
	}

	async createReport(input: CreateBugReportInput, user: BugReportUser): Promise<BugReport> {
		const now = new Date().toISOString();
		const newReport: BugReport = {
			id: crypto.randomUUID(),
			title: input.title.trim(),
			description: (input.description ?? "").trim(),
			category: input.category ?? "general",
			severity: input.severity ?? "medium",
			status: "open",
			pageUrl: input.pageUrl,
			mediaId: input.mediaId,
			mediaTitle: input.mediaTitle,
			deviceInfo: input.deviceInfo,
			logs: input.logs?.slice(-MAX_LOG_CHARS),
			reportedBy: user,
			createdAt: now,
			updatedAt: now,
		};

		assertStorableRecord(newReport);

		await this.serialize(async () => {
			await this.ensureMigrated();
			const ids = await this.readIndex();
			// Read (and sweep stale/corrupt ids from the index) before the cap verdict:
			// dead ids must not count against it and refuse creates into an empty store.
			const reports = await this.readReports(ids);
			if (reports.length >= MAX_STORED_REPORTS) {
				throw new ReportConflictError(`Report storage is full (${MAX_STORED_REPORTS} reports). Delete closed reports first.`);
			}

			const activeReportsCount = reports.filter(
				(r) => r.reportedBy.userId === user.userId && (r.status === "open" || r.status === "in_progress"),
			).length;
			if (activeReportsCount >= this.config.maxActiveReportsPerUser) {
				throw new ReportConflictError(
					`Active report limit reached (${this.config.maxActiveReportsPerUser}). Wait for earlier reports to be resolved.`,
				);
			}

			await this.host.storage.set(this.reportKey(newReport.id), newReport);
			await this.host.storage.update(INDEX_KEY, (current) => appendId(current, newReport.id));
		});

		if ((input.logs?.length ?? 0) > MAX_LOG_CHARS) {
			this.host.logger.info("Bug report logs were trimmed to their newest characters", { id: newReport.id, maxChars: MAX_LOG_CHARS });
		}
		this.host.logger.info("New bug report created", {
			id: newReport.id,
			category: newReport.category,
			severity: newReport.severity,
			userId: user.userId,
		});

		return newReport;
	}

	async updateReport(id: string, input: UpdateBugReportInput): Promise<BugReport> {
		return await this.serialize(async () => {
			await this.ensureMigrated();
			const stored = await this.host.storage.update(this.reportKey(id), (current) => {
				if (!isBugReport(current)) {
					throw new ReportNotFoundError(`Report with ID "${id}" does not exist.`);
				}

				const now = new Date().toISOString();
				const updatedStatus = input.status ?? current.status;
				const isResolving =
					(updatedStatus === "resolved" || updatedStatus === "closed") && current.status !== "resolved" && current.status !== "closed";
				const isReopening =
					(updatedStatus === "open" || updatedStatus === "in_progress") &&
					(current.status === "resolved" || current.status === "closed" || current.status === "rejected");

				const updated = {
					...current,
					...(input.status ? { status: input.status } : {}),
					...(input.severity ? { severity: input.severity } : {}),
					...(input.adminNotes !== undefined ? { adminNotes: input.adminNotes } : {}),
					...(isResolving ? { resolvedAt: now } : {}),
					...(isReopening ? { resolvedAt: undefined } : {}),
					updatedAt: now,
				};
				assertStorableRecord(updated);

				return updated;
			});

			if (!isBugReport(stored)) {
				throw new ReportNotFoundError(`Report with ID "${id}" does not exist.`);
			}

			this.host.logger.info("Bug report updated", {
				id,
				status: stored.status,
				severity: stored.severity,
			});

			return stored;
		});
	}

	async deleteReport(id: string, userId?: string, isAdmin?: boolean): Promise<void> {
		await this.serialize(async () => {
			await this.ensureMigrated();
			const report = await this.readReport(id);

			if (!report) {
				throw new ReportNotFoundError(`Report with ID "${id}" was not found.`);
			}

			if (!isAdmin && report.reportedBy.userId !== userId) {
				throw new ReportPermissionError("You do not have permission to delete this report.");
			}

			await this.host.storage.delete(this.reportKey(id));
			await this.host.storage.update(INDEX_KEY, (current) => removeIds(current, [id]));
		});

		this.host.logger.info("Bug report deleted", { id, deletedBy: userId, isAdmin });
	}

	async getSummary(): Promise<ReportsSummary> {
		const all = await this.getAllReports();

		const summary: ReportsSummary = {
			total: all.length,
			open: 0,
			inProgress: 0,
			resolved: 0,
			closed: 0,
			rejected: 0,
			byCategory: {
				playback: 0,
				metadata: 0,
				subtitles: 0,
				ui: 0,
				performance: 0,
				general: 0,
				other: 0,
			},
			bySeverity: {
				low: 0,
				medium: 0,
				high: 0,
				critical: 0,
			},
		};

		for (const r of all) {
			if (r.status === "open") summary.open++;
			else if (r.status === "in_progress") summary.inProgress++;
			else if (r.status === "resolved") summary.resolved++;
			else if (r.status === "closed") summary.closed++;
			else summary.rejected++;

			if (r.category in summary.byCategory) {
				const current = summary.byCategory[r.category] ?? 0;
				summary.byCategory[r.category] = current + 1;
			} else {
				summary.byCategory[r.category] = 1;
			}

			if (r.severity in summary.bySeverity) {
				const current = summary.bySeverity[r.severity] ?? 0;
				summary.bySeverity[r.severity] = current + 1;
			}
		}

		return summary;
	}

	async cleanupOldReports(): Promise<number> {
		if (this.config.retentionDays <= 0) return 0;

		const cutoffTime = Date.now() - this.config.retentionDays * 24 * 60 * 60 * 1000;
		const removedIds = await this.serialize(async () => {
			await this.ensureMigrated();
			const expired = (await this.getAllReports())
				.filter(
					(r) =>
						(r.status === "closed" || r.status === "rejected" || r.status === "resolved") && new Date(r.updatedAt).getTime() < cutoffTime,
				)
				.map((r) => r.id);

			for (const id of expired) await this.host.storage.delete(this.reportKey(id));
			if (expired.length > 0) await this.host.storage.update(INDEX_KEY, (current) => removeIds(current, expired));

			return expired;
		});

		if (removedIds.length > 0) {
			this.host.logger.info(`Cleaned up ${removedIds.length} expired bug reports.`);
		}

		return removedIds.length;
	}

	private async serialize<T>(operation: () => Promise<T>): Promise<T> {
		const previous = this.writeQueue;
		const finished = Promise.withResolvers<void>();
		this.writeQueue = finished.promise;
		try {
			await previous;

			return await operation();
		} finally {
			finished.resolve();
		}
	}

	private reportKey(id: string): string {
		return `${REPORT_KEY_PREFIX}${id}`;
	}

	private async readReport(id: string): Promise<BugReport | undefined> {
		const entry = await this.readReportEntry(id);
		// A corrupt entry met on a single read is deleted and dropped from the
		// index too, so it cannot squat there against the stored-reports cap forever.
		if (entry.corrupt) {
			await this.host.storage.delete(this.reportKey(id));
			await this.removeFromIndex([id]);
		}

		return entry.report;
	}

	/**
	 * `corrupt` marks a value living under the key that fails validation. Such
	 * entries are invisible to readers, so their ids are dropped from the index
	 * when met (see {@link readReports}); only already-corrupt data reaches this.
	 */
	private async readReportEntry(id: string): Promise<{ report: BugReport | undefined; corrupt: boolean }> {
		const stored = await this.host.storage.get(this.reportKey(id));
		if (isBugReport(stored)) return { report: stored, corrupt: false };

		return { report: undefined, corrupt: stored !== undefined };
	}

	private async removeFromIndex(ids: readonly string[]): Promise<void> {
		if (ids.length === 0) return;
		await this.host.storage.update(INDEX_KEY, (current) => removeIds(current, ids));
	}

	private async readReports(ids: readonly string[]): Promise<BugReport[]> {
		const reports: BugReport[] = [];
		// Ids from the index whose entry is corrupt or gone: corrupt values are
		// deleted, and all stale ids are dropped from the index in one update, so
		// they stop counting against the cap.
		const staleIds: string[] = [];
		const corruptIds: string[] = [];
		for (let start = 0; start < ids.length; start += READ_BATCH_SIZE) {
			const batch = await Promise.all(
				ids.slice(start, start + READ_BATCH_SIZE).map(async (id) => ({ id, entry: await this.readReportEntry(id) })),
			);
			for (const { id, entry } of batch) {
				if (entry.report) reports.push(entry.report);
				else {
					staleIds.push(id);
					if (entry.corrupt) corruptIds.push(id);
				}
			}
		}
		await Promise.all(corruptIds.map((id) => this.host.storage.delete(this.reportKey(id))));
		await this.removeFromIndex(staleIds);

		return reports;
	}

	private async readIndex(): Promise<string[]> {
		await this.ensureMigrated();
		const stored = await this.host.storage.get(INDEX_KEY);
		if (isStringArray(stored) && stored.length > 0) return stored;

		// A corrupt (or wiped) index must not orphan the reports behind their
		// per-report keys: rebuild the id list from the keys that are actually
		// stored, and persist it so later reads take the fast path again. The
		// sweep in readReports drops ids whose entries no longer validate.
		const keys = await this.host.storage.list(REPORT_KEY_PREFIX);
		const ids = keys
			.filter((key) => key.startsWith(REPORT_KEY_PREFIX))
			.map((key) => key.slice(REPORT_KEY_PREFIX.length))
			.filter((id) => id !== "" && this.reportKey(id).length <= 128);
		const capped = await this.capRebuiltIds(ids);
		if (capped.length === 0) return [];

		try {
			// Merge, never replace: a concurrent create may have appended its id
			// between the read above and this write. The merge keeps current ids
			// first, so the concurrent report wins the cap over rebuilt ones.
			const merged = await this.host.storage.update(INDEX_KEY, (current) => mergeIds(current, capped).slice(0, MAX_STORED_REPORTS));
			if (isStringArray(merged)) return merged;
		} catch (error) {
			this.host.logger.warn("Failed to persist the rebuilt bug report index", {
				error: error instanceof Error ? error.message : String(error),
			});
		}

		return capped;
	}

	/**
	 * The rebuilt ids capped to the index budget. More stored keys than the cap
	 * can only exist after a corrupt/wiped index; the newest reports by createdAt
	 * are kept (id breaks ties) so the survivors are deterministic instead of
	 * depending on the host's key order. Unreadable entries are dropped here;
	 * readReports also sweeps them out of the index.
	 */
	private async capRebuiltIds(ids: readonly string[]): Promise<string[]> {
		if (ids.length <= MAX_STORED_REPORTS) return [...ids];

		const entries: Array<{ id: string; createdAt: string }> = [];
		for (let start = 0; start < ids.length; start += READ_BATCH_SIZE) {
			const batch = await Promise.all(
				ids.slice(start, start + READ_BATCH_SIZE).map(async (id) => ({ id, entry: await this.readReportEntry(id) })),
			);
			for (const { id, entry } of batch) {
				if (entry.report) entries.push({ id, createdAt: entry.report.createdAt });
			}
		}

		return entries
			.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
			.slice(0, MAX_STORED_REPORTS)
			.map((entry) => entry.id);
	}

	/** Moves reports kept by earlier versions into per-report keys once. Every caller shares that run, so no write can interleave with it. */
	private ensureMigrated(): Promise<void> {
		this.migration ??= this.migrateLegacyList();

		return this.migration;
	}

	/** Each step can run again, so an interrupted move is safe. A failed run is retried by the next caller. */
	private async migrateLegacyList(): Promise<void> {
		try {
			const legacy = await this.host.storage.get(LEGACY_LIST_KEY);
			if (legacy === undefined) return;
			if (!Array.isArray(legacy)) {
				this.host.logger.warn("Keeping invalid legacy bug report storage", { key: LEGACY_LIST_KEY });
				return;
			}

			// One malformed entry must not hide the valid ones: move what validates, then rewrite the
			// legacy value to hold only the malformed entries. Keeping the migrated snapshot in it would
			// replay it on every restart, reverting newer writes and resurrecting deleted reports.
			const valid: BugReport[] = [];
			const malformed: unknown[] = [];
			for (const item of legacy) {
				if (isBugReport(item)) valid.push(item);
				else malformed.push(item);
			}

			for (const report of valid) await this.host.storage.set(this.reportKey(report.id), report);
			if (valid.length > 0) {
				const legacyIds = valid.map((report) => report.id);
				await this.host.storage.update(INDEX_KEY, (current) => mergeIds(current, legacyIds));
			}
			if (malformed.length > 0) {
				// A value holding only malformed entries was already shrunk (and reported) by an earlier
				// run: leave it untouched and stay silent instead of rewriting and warning on every restart.
				if (valid.length > 0) {
					this.host.logger.warn(
						"Skipped malformed legacy bug reports during migration; keeping only the malformed entries in the legacy value",
						{ malformedCount: malformed.length },
					);
					await this.host.storage.set(LEGACY_LIST_KEY, malformed);
				}
				return;
			}
			await this.host.storage.delete(LEGACY_LIST_KEY);
		} catch (error) {
			this.migration = undefined;
			throw error;
		}
	}
}

const REPORT_CATEGORIES: ReadonlySet<string> = new Set(["playback", "metadata", "subtitles", "ui", "performance", "general", "other"]);
const REPORT_SEVERITIES: ReadonlySet<string> = new Set(["low", "medium", "high", "critical"]);
const REPORT_STATUSES: ReadonlySet<string> = new Set(["open", "in_progress", "resolved", "closed", "rejected"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOptionalString(value: unknown): boolean {
	return value === undefined || typeof value === "string";
}

/**
 * Deep enough for every field the manager dereferences (`reportedBy.userId`, the
 * search fields, the summary buckets): a shallow `{id}` entry must be dropped as
 * malformed instead of crashing the user-scoped list.
 */
function isBugReport(value: unknown): value is BugReport {
	if (!isRecord(value)) return false;
	if (!(typeof value.id === "string" && value.id !== "")) return false;
	if (typeof value.title !== "string" || typeof value.description !== "string") return false;
	if (typeof value.category !== "string" || !REPORT_CATEGORIES.has(value.category)) return false;
	if (typeof value.severity !== "string" || !REPORT_SEVERITIES.has(value.severity)) return false;
	if (typeof value.status !== "string" || !REPORT_STATUSES.has(value.status)) return false;
	if (typeof value.createdAt !== "string" || typeof value.updatedAt !== "string") return false;
	if (!isRecord(value.reportedBy) || typeof value.reportedBy.userId !== "string" || value.reportedBy.userId === "") return false;
	if (!(isOptionalString(value.reportedBy.profileId) && isOptionalString(value.reportedBy.role))) return false;
	for (const key of ["pageUrl", "mediaId", "mediaTitle", "logs", "adminNotes", "resolvedAt"] as const) {
		if (!isOptionalString(value[key])) return false;
	}
	if (value.deviceInfo !== undefined) {
		if (!isRecord(value.deviceInfo)) return false;
		for (const key of ["browser", "os", "screenResolution", "language", "userAgent"] as const) {
			if (!isOptionalString(value.deviceInfo[key])) return false;
		}
	}

	return true;
}

/**
 * The exact byte check the host applies to a stored value, run before writing:
 * per-field character caps bound each field, but their sum can still exceed the
 * value limit in multi-byte text, and that must refuse cleanly here instead of
 * failing inside storage.
 */
function assertStorableRecord(record: unknown): void {
	const bytes = new TextEncoder().encode(JSON.stringify(record)).byteLength;
	if (bytes > MAX_STORED_VALUE_BYTES) {
		throw new ReportTooLargeError(`Report exceeds the maximum storable size (${bytes} of ${MAX_STORED_VALUE_BYTES} bytes).`);
	}
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function appendId(current: unknown, id: string): string[] {
	const ids = isStringArray(current) ? current : [];

	return ids.includes(id) ? ids : [...ids, id];
}

function mergeIds(current: unknown, added: readonly string[]): string[] {
	return [...new Set([...(isStringArray(current) ? current : []), ...added])];
}

function removeIds(current: unknown, removed: readonly string[]): string[] {
	const drop = new Set(removed);

	return (isStringArray(current) ? current : []).filter((id) => !drop.has(id));
}
