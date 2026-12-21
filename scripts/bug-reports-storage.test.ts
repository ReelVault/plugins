import { describe, expect, spyOn, test } from "bun:test";

import { createPluginTestHost } from "@reelvault/sdk/testing";

import type { BugReportsConfig } from "../plugins/bug-reports/config";
import plugin from "../plugins/bug-reports/index";
import { ReportNotFoundError, ReportPermissionError, ReportsManager } from "../plugins/bug-reports/src/reports-manager";
import type { BugReport, BugReportUser } from "../plugins/bug-reports/types";

/** The host's limit for one stored value (serverConfig.plugins.storage.maxValueBytes). */
const VALUE_LIMIT_BYTES = 64 * 1024;

type Host = Parameters<NonNullable<typeof plugin.setup>>[0];

const config: BugReportsConfig = { notifyAdminsOnReport: true, maxActiveReportsPerUser: 2, retentionDays: 90 };
const alice: BugReportUser = { userId: "alice" };
const bob: BugReportUser = { userId: "bob" };

function legacyReport(id: string, updatedAt: string): BugReport {
	return {
		id,
		title: `Report ${id}`,
		description: "",
		category: "general",
		severity: "medium",
		status: "open",
		reportedBy: alice,
		createdAt: updatedAt,
		updatedAt,
	};
}

describe("bug report storage", () => {
	test("keeps each report under its own key and lists them all", async () => {
		const host = createPluginTestHost();
		const manager = new ReportsManager(host, config);

		const first = await manager.createReport({ title: "Playback stutters" }, alice);
		const second = await manager.createReport({ title: "Subtitles drift" }, bob);

		expect(await host.storage.get(`bug_report_${first.id}`)).toBeDefined();
		expect(await host.storage.get(`bug_report_${second.id}`)).toBeDefined();
		expect((await manager.listReports()).map((report) => report.id).toSorted()).toEqual([first.id, second.id].toSorted());
	});

	test("sweeps missing and corrupt index ids out of the index on read", async () => {
		const host = createPluginTestHost();
		const manager = new ReportsManager(host, config);
		const created = await manager.createReport({ title: "Kept" }, alice);
		await host.storage.set("bug_report_corrupt-1", { id: "corrupt-1" });
		await host.storage.set("bug_reports_index", [created.id, "missing-1", "corrupt-1"]);

		expect((await manager.getAllReports()).map((report) => report.id)).toEqual([created.id]);
		expect(await host.storage.get("bug_reports_index")).toEqual([created.id]);
		// The corrupt value is deleted too, not just hidden from the index.
		expect(await host.storage.get("bug_report_corrupt-1")).toBeUndefined();
	});

	test("rebuilds a corrupt index from the per-report keys instead of orphaning every report", async () => {
		const host = createPluginTestHost();
		const manager = new ReportsManager(host, config);
		const first = await manager.createReport({ title: "First" }, alice);
		const second = await manager.createReport({ title: "Second" }, bob);
		await host.storage.set("bug_reports_index", "corrupt");

		expect((await manager.getAllReports()).map((report) => report.id).toSorted()).toEqual([first.id, second.id].toSorted());
		const rebuilt: unknown = await host.storage.get("bug_reports_index");
		expect(rebuilt).toHaveLength(2);
		expect(rebuilt).toContain(first.id);
		expect(rebuilt).toContain(second.id);
	});

	test("a rebuild merges with a concurrent create instead of overwriting its id", async () => {
		const host = createPluginTestHost();
		const manager = new ReportsManager(host, config);
		const existing = await manager.createReport({ title: "Existing" }, alice);
		const concurrent = legacyReport("concurrent-1", "2024-01-01T00:00:00.000Z");
		await host.storage.set("bug_reports_index", []);

		const originalList = host.storage.list.bind(host.storage);
		let injected = false;
		host.storage.list = async (prefix?: string) => {
			const keys = await originalList(prefix);
			// The rebuild has just listed its keys; a create now stores and indexes a report before the rebuild persists.
			if (!injected && prefix === "bug_report_") {
				injected = true;
				await host.storage.set("bug_report_concurrent-1", concurrent);
				await host.storage.update("bug_reports_index", (current) => [
					...(Array.isArray(current) ? current.filter((id): id is string => typeof id === "string") : []),
					"concurrent-1",
				]);
			}
			return keys;
		};

		const listed = await manager.getAllReports();
		host.storage.list = originalList;

		expect(await host.storage.get("bug_reports_index")).toContain("concurrent-1");
		expect(listed.map((report) => report.id).toSorted()).toEqual([existing.id, "concurrent-1"].toSorted());
	});

	test("caps a rebuilt index deterministically to the newest reports", async () => {
		const host = createPluginTestHost();
		const total = 1_502;
		for (let index = 0; index < total; index += 1) {
			const id = `cap-${index}`;
			const createdAt = new Date(Date.UTC(2020, 0, 1) + index * 1_000).toISOString();
			await host.storage.set(`bug_report_${id}`, legacyReport(id, createdAt));
		}
		await host.storage.set("bug_reports_index", "corrupt");
		const manager = new ReportsManager(host, config);

		const listed = await manager.getAllReports();

		expect(listed).toHaveLength(1_500);
		const ids = listed.map((report) => report.id);
		expect(ids).not.toContain("cap-0");
		expect(ids).not.toContain("cap-1");
		expect(ids).toContain("cap-1501");
		const index = (await host.storage.get("bug_reports_index")) as string[];
		expect(index).toHaveLength(1_500);
		expect(new Set(index)).toEqual(new Set(ids));
	});

	test("refuses a new report when the stored-report cap is reached", async () => {
		const host = createPluginTestHost();
		const closed = { ...legacyReport("seed", "2024-01-01T00:00:00.000Z"), status: "closed" as const };
		for (let index = 0; index < 1_500; index += 1) {
			const id = `full-${index}`;
			await host.storage.set(`bug_report_${id}`, { ...closed, id, title: `Report ${id}`, reportedBy: bob });
		}
		await host.storage.set(
			"bug_reports_index",
			Array.from({ length: 1_500 }, (_, index) => `full-${index}`),
		);
		const manager = new ReportsManager(host, config);

		await expect(manager.createReport({ title: "One too many" }, alice)).rejects.toMatchObject({
			code: "bug_reports.conflict",
			message: expect.stringContaining("storage is full"),
		});
	});

	test("sweeps stale index ids before applying the storage cap", async () => {
		const host = createPluginTestHost();
		await host.storage.set(
			"bug_reports_index",
			Array.from({ length: 1_500 }, (_, index) => `missing-${index}`),
		);
		const manager = new ReportsManager(host, config);

		const created = await manager.createReport({ title: "Fresh" }, alice);

		expect(await host.storage.get("bug_reports_index")).toEqual([created.id]);
	});

	test("moves reports kept in the legacy single value into per-report keys on first use", async () => {
		const host = createPluginTestHost();
		await host.storage.set("bug_reports_list", [legacyReport("r1", new Date().toISOString())]);
		const manager = new ReportsManager(host, config);

		expect((await manager.getReportById("r1"))?.title).toBe("Report r1");
		expect(await host.storage.get("bug_reports_list")).toBeUndefined();
		expect(await host.storage.get("bug_report_r1")).toBeDefined();
	});

	test("migrates valid legacy reports when another entry is malformed, deep-validates entries and shrinks the legacy value", async () => {
		const host = createPluginTestHost();
		await host.storage.set("bug_reports_list", [
			legacyReport("r1", "2024-01-01T00:00:00.000Z"),
			{ id: "x" },
			legacyReport("r2", "2024-01-02T00:00:00.000Z"),
		]);
		const warn = spyOn(host.logger, "warn");
		const manager = new ReportsManager(host, config);

		// The {id:"x"} entry used to pass the shallow guard and crash the user-scoped/search filters.
		expect((await manager.listReports({ userId: "alice", search: "report" })).map((report) => report.id)).toEqual(["r2", "r1"]);
		expect(await host.storage.get("bug_reports_list")).toEqual([{ id: "x" }]);
		expect(await host.storage.get("bug_report_r1")).toBeDefined();
		expect(warn).toHaveBeenCalledTimes(1);

		await manager.getAllReports();
		expect(warn).toHaveBeenCalledTimes(1);
	});

	test("a restart after a partial legacy migration does not replay the snapshot over newer writes", async () => {
		const host = createPluginTestHost();
		await host.storage.set("bug_reports_list", [
			legacyReport("r1", "2024-01-01T00:00:00.000Z"),
			{ id: "x" },
			legacyReport("r2", "2024-01-02T00:00:00.000Z"),
		]);
		const manager = new ReportsManager(host, config);
		expect((await manager.getAllReports()).map((report) => report.id)).toEqual(["r1", "r2"]);
		await manager.updateReport("r1", { status: "resolved" });
		await manager.deleteReport("r2", "alice");

		const warn = spyOn(host.logger, "warn");
		const restarted = new ReportsManager(host, config);

		expect((await restarted.getReportById("r1"))?.status).toBe("resolved");
		expect(await restarted.getReportById("r2")).toBeNull();
		expect(await host.storage.get("bug_reports_list")).toEqual([{ id: "x" }]);
		expect(warn).not.toHaveBeenCalled();
	});

	test("refuses a new report once the user has the maximum of open ones", async () => {
		const host = createPluginTestHost();
		const manager = new ReportsManager(host, config);
		await manager.createReport({ title: "One" }, alice);
		await manager.createReport({ title: "Two" }, alice);

		await expect(manager.createReport({ title: "Three" }, alice)).rejects.toMatchObject({ code: "bug_reports.conflict" });
	});

	test("checks the active-report limit against submissions that arrive together", async () => {
		const host = createPluginTestHost();
		const manager = new ReportsManager(host, config);

		const results = await Promise.allSettled([
			manager.createReport({ title: "One" }, alice),
			manager.createReport({ title: "Two" }, alice),
			manager.createReport({ title: "Three" }, alice),
		]);

		expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(2);
		expect(await manager.listReports({ userId: "alice" })).toHaveLength(2);
	});

	test("lets only the reporter or an admin delete a report", async () => {
		const host = createPluginTestHost();
		const manager = new ReportsManager(host, config);
		const report = await manager.createReport({ title: "Mine" }, alice);

		await expect(manager.deleteReport(report.id, "bob")).rejects.toBeInstanceOf(ReportPermissionError);
		await manager.deleteReport(report.id, "admin", true);
		await expect(manager.deleteReport(report.id, "admin", true)).rejects.toBeInstanceOf(ReportNotFoundError);
		expect(await manager.getReportById(report.id)).toBeNull();
	});

	test("keeps only the newest log characters of a report", async () => {
		const host = createPluginTestHost();
		const manager = new ReportsManager(host, config);
		const logs = `${"x".repeat(20_000)}END`;

		const report = await manager.createReport({ title: "Long logs", logs }, alice);

		expect(report.logs?.length).toBe(16_000);
		expect(report.logs?.endsWith("END")).toBe(true);
	});

	test("keeps a report with the longest logs under the storage value limit", async () => {
		const host = createPluginTestHost();
		const manager = new ReportsManager(host, config);

		// "€" takes 3 bytes in UTF-8, the widest character the logs can hold per character.
		const report = await manager.createReport({ title: "Wide logs", logs: "€".repeat(30_000) }, alice);

		const stored = await host.storage.get(`bug_report_${report.id}`);
		expect(new TextEncoder().encode(JSON.stringify(stored)).byteLength).toBeLessThan(VALUE_LIMIT_BYTES);
	});

	test("removes closed reports past retention from storage and from the index", async () => {
		const host = createPluginTestHost();
		const manager = new ReportsManager(host, { ...config, retentionDays: 1 });
		const report = await manager.createReport({ title: "Old" }, alice);
		await manager.updateReport(report.id, { status: "closed" });
		const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
		const key = `bug_report_${report.id}`;
		await host.storage.set(key, { ...((await host.storage.get(key)) as BugReport), updatedAt: threeDaysAgo });

		expect(await manager.cleanupOldReports()).toBe(1);
		expect(await host.storage.get(key)).toBeUndefined();
		expect(await host.storage.get("bug_reports_index")).toEqual([]);
	});

	test("registers cleanup as a server-identified job with a server-assigned daily trigger", async () => {
		const host = createPluginTestHost({
			capabilities: {
				declared: ["httpRoute", "storage", "jobs", "notification"],
				granted: ["httpRoute", "storage", "jobs", "notification"],
			},
			config,
		});
		await plugin.setup(host as unknown as Host);

		expect(host.registeredTasks).toEqual([]);
		expect(host.registeredJobs).toHaveLength(1);
		const job = host.registeredJobs[0];
		expect(job?.title).toBe("Bug Reports cleanup");
		// The plugin supplies no name; the host assigns the job identity.
		expect(job?.name).toBeTruthy();
		expect(job?.name).not.toBe("bug-reports-cleanup");
		expect(job?.triggers).toHaveLength(1);
		expect(job?.triggers?.[0]).toMatchObject({ type: "interval", intervalMinutes: 1440 });
		// The plugin supplies no trigger id; the host assigns it.
		expect(job?.triggers?.[0]?.id).toBeTruthy();
		expect(job?.triggers?.[0]?.id).not.toBe("bug-reports-cleanup-daily");
		if (!job?.name) throw new Error("cleanup job was not registered");
		expect(await host.runJob(job.name, {})).toBe("No bug reports needed cleanup");
	});

	test("clears the resolution time when a closed report is reopened", async () => {
		const host = createPluginTestHost();
		const manager = new ReportsManager(host, config);
		const report = await manager.createReport({ title: "Reopen me" }, alice);
		const resolved = await manager.updateReport(report.id, { status: "resolved" });

		expect(typeof resolved.resolvedAt).toBe("string");
		const reopened = await manager.updateReport(report.id, { status: "open" });

		expect(reopened.resolvedAt).toBeUndefined();
	});

	test("route schema rejects malformed and oversized report fields before the handler runs", async () => {
		const host = createPluginTestHost({
			capabilities: {
				declared: ["httpRoute", "storage", "jobs", "notification"],
				granted: ["httpRoute", "storage", "jobs", "notification"],
			},
			config,
		});
		await plugin.setup(host as unknown as Host);
		const user = { id: "alice", role: "user", profileId: "alice-profile" };

		const schemaRejected: unknown[] = [
			"not an object",
			{},
			{ title: "x".repeat(501) },
			{ title: "Ok", description: "x".repeat(2_001) },
			{ title: "Ok", pageUrl: "x".repeat(2_049) },
			{ title: "Ok", mediaTitle: "x".repeat(501) },
			{ title: "Ok", mediaId: "x".repeat(257) },
			{ title: "Ok", deviceInfo: { browser: "x".repeat(513) } },
			{ title: "Ok", deviceInfo: { os: "x".repeat(513) } },
			{ title: "Ok", deviceInfo: { screenResolution: "x".repeat(513) } },
			{ title: "Ok", deviceInfo: { language: "x".repeat(513) } },
			{ title: "Ok", deviceInfo: { userAgent: "x".repeat(513) } },
			{ title: "Ok", deviceInfo: { userAgent: "x".repeat(100_000) } },
		];
		for (const body of schemaRejected) {
			await expect(host.callRoute("POST", "/reports", { user, body })).rejects.toMatchObject({
				code: "plugin.route_request_invalid",
			});
		}

		// The handler's manual validation stays as the fallback for semantic checks.
		const blank = await host.callRoute("POST", "/reports", { user, body: { title: "   " } });
		expect(blank.status).toBe(400);
		expect(blank.body).toMatchObject({ code: "bug_reports.invalid_report", error: "The 'title' field is required." });

		await expect(host.callRoute("GET", "/reports", { user, query: { status: "bogus" } })).rejects.toMatchObject({
			code: "plugin.route_request_invalid",
		});
		await expect(host.callRoute("GET", "/reports", { user, query: { search: "x".repeat(501) } })).rejects.toMatchObject({
			code: "plugin.route_request_invalid",
		});

		const accepted = await host.callRoute("POST", "/reports", {
			user,
			body: {
				title: "x".repeat(500),
				description: "x".repeat(2_000),
				pageUrl: "x".repeat(2_048),
				mediaId: "x".repeat(256),
				mediaTitle: "x".repeat(500),
				deviceInfo: {
					browser: "x".repeat(512),
					os: "x".repeat(512),
					screenResolution: "x".repeat(512),
					language: "x".repeat(512),
					userAgent: "x".repeat(512),
				},
			},
		});
		expect(accepted.status).toBe(201);
		expect(host.createdAdminNotifications).toHaveLength(1);
		expect(host.createdAdminNotifications[0]?.message).toBe("Category: general, Priority: medium");
	});

	test("keeps only the newest log characters submitted over the route", async () => {
		const host = createPluginTestHost({
			capabilities: {
				declared: ["httpRoute", "storage", "jobs", "notification"],
				granted: ["httpRoute", "storage", "jobs", "notification"],
			},
			config,
		});
		await plugin.setup(host as unknown as Host);
		const user = { id: "alice", role: "user", profileId: "alice-profile" };

		const response = await host.callRoute("POST", "/reports", {
			user,
			body: { title: "Long logs", logs: `${"x".repeat(20_000)}END` },
		});

		expect(response.status).toBe(201);
		const body = response.body as { report: BugReport };
		expect(body.report.logs?.length).toBe(16_000);
		expect(body.report.logs?.endsWith("END")).toBe(true);
	});

	test("route params schema refuses ids that cannot be storage keys before the handler runs", async () => {
		const host = createPluginTestHost({
			capabilities: {
				declared: ["httpRoute", "storage", "jobs", "notification"],
				granted: ["httpRoute", "storage", "jobs", "notification"],
			},
			config,
		});
		await plugin.setup(host as unknown as Host);
		const user = { id: "alice", role: "user", profileId: "alice-profile" };
		const admin = { id: "admin", role: "admin", profileId: "admin-profile" };
		const longId = "x".repeat(200);

		for (const path of ["/reports/item/bad%2Fid", "/reports/item/bad id", `/reports/item/${longId}`]) {
			await expect(host.callRoute("GET", path, { user })).rejects.toMatchObject({ code: "plugin.route_request_invalid" });
		}
		for (const path of ["/reports/bad%2Fid", `/reports/${longId}`]) {
			await expect(host.callRoute("PATCH", path, { user: admin, body: { status: "closed" } })).rejects.toMatchObject({
				code: "plugin.route_request_invalid",
			});
			await expect(host.callRoute("DELETE", path, { user })).rejects.toMatchObject({
				code: "plugin.route_request_invalid",
			});
		}

		// A well-formed id still reaches the lookup and answers 404 when absent.
		const missing = await host.callRoute("GET", "/reports/item/does-not-exist-123", { user });
		expect(missing.status).toBe(404);
	});

	test("accepts every field at its cap in ASCII but refuses the same report in multi-byte text whose assembled record exceeds the storage value limit", async () => {
		const host = createPluginTestHost({
			capabilities: {
				declared: ["httpRoute", "storage", "jobs", "notification"],
				granted: ["httpRoute", "storage", "jobs", "notification"],
			},
			config,
		});
		await plugin.setup(host as unknown as Host);
		const user = { id: "alice", role: "user", profileId: "alice-profile" };
		// Every free-text field at its per-field cap. In ASCII the assembled record
		// fits; in three-byte characters the same caps sum past the host's 64 KiB
		// value limit, which must answer 400, not a storage-error 500.
		const atCap = (char: string) => ({
			title: char.repeat(500),
			description: char.repeat(2_000),
			pageUrl: char.repeat(2_048),
			mediaId: char.repeat(256),
			mediaTitle: char.repeat(500),
			deviceInfo: {
				browser: char.repeat(512),
				os: char.repeat(512),
				screenResolution: char.repeat(512),
				language: char.repeat(512),
				userAgent: char.repeat(512),
			},
			logs: char.repeat(16_000),
		});

		const ascii = await host.callRoute("POST", "/reports", { user, body: atCap("x") });
		expect(ascii.status).toBe(201);

		const wide = await host.callRoute("POST", "/reports", { user, body: atCap("漢") });
		expect(wide.status).toBe(400);
		expect(await host.storage.list("bug_report_")).toHaveLength(1);
	});

	test("refuses an update that would push a stored report past the storage value limit", async () => {
		const host = createPluginTestHost({
			capabilities: {
				declared: ["httpRoute", "storage", "jobs", "notification"],
				granted: ["httpRoute", "storage", "jobs", "notification"],
			},
			config,
		});
		await plugin.setup(host as unknown as Host);
		const manager = new ReportsManager(host, config);
		const admin = { id: "admin", role: "admin", profileId: "admin-profile" };
		// Near the limit but storable: about 62 KiB of three-byte text.
		const created = await manager.createReport(
			{
				title: "€".repeat(500),
				description: "€".repeat(2_000),
				pageUrl: "€".repeat(2_048),
				logs: "€".repeat(15_000),
				deviceInfo: { browser: "€".repeat(512), userAgent: "€".repeat(512) },
			},
			alice,
		);

		const response = await host.callRoute("PATCH", `/reports/${created.id}`, { user: admin, body: { adminNotes: "€".repeat(2_000) } });

		expect(response.status).toBe(400);
		expect((await manager.getReportById(created.id))?.adminNotes).toBeUndefined();
	});
});
