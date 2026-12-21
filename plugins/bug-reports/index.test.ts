import { describe, expect, test } from "bun:test";

import { createPluginTestHost } from "@reelvault/sdk/testing";

import type { BugReportsConfig } from "./config";
import plugin from "./index";
import type { BugReport } from "./types";

const config: BugReportsConfig = { notifyAdminsOnReport: true, maxActiveReportsPerUser: 1, retentionDays: 90 };

type Host = Parameters<NonNullable<typeof plugin.setup>>[0];

const ALICE = { id: "alice", role: "user", profileId: "alice-profile" };
const BOB = { id: "bob", role: "user", profileId: "bob-profile" };
const ADMIN = { id: "admin", role: "admin", profileId: "admin-profile" };

async function startPlugin() {
	const host = createPluginTestHost({ ...config });
	await plugin.setup(host as unknown as Host);
	return host;
}

interface CreatedReport {
	report: BugReport;
}

describe("bug reports routes", () => {
	test("a user creates a report, admins are notified, and other users cannot read it", async () => {
		const host = await startPlugin();

		const created = await host.callRoute("POST", "/reports", {
			user: ALICE,
			body: { title: "Playback stutters", description: "Every few seconds.", category: "playback", severity: "high" },
		});
		expect(created.status).toBe(201);
		const report = (created.body as CreatedReport).report;
		expect(report).toMatchObject({ title: "Playback stutters", status: "open", reportedBy: { userId: "alice" } });
		expect(host.createdAdminNotifications).toHaveLength(1);
		expect(host.createdAdminNotifications[0]).toMatchObject({ type: "bug-report", title: "New bug report: Playback stutters" });

		const ownList = await host.callRoute("GET", "/reports", { user: ALICE });
		expect(ownList.body).toMatchObject({ total: 1 });
		const bobList = await host.callRoute("GET", "/reports", { user: BOB });
		expect(bobList.body).toMatchObject({ total: 0 });

		const forbidden = await host.callRoute("GET", `/reports/item/${report.id}`, { user: BOB });
		expect(forbidden.status).toBe(403);
		expect(forbidden.body).toMatchObject({ code: "bug_reports.forbidden" });
		const owned = await host.callRoute("GET", `/reports/item/${report.id}`, { user: ALICE });
		expect(owned.status).toBe(200);
	});

	test("enforces the per-user active limit and rejects blank titles", async () => {
		const host = await startPlugin();
		const blank = await host.callRoute("POST", "/reports", { user: ALICE, body: { title: "   " } });
		expect(blank.status).toBe(400);
		expect(blank.body).toMatchObject({ code: "bug_reports.invalid_report", error: "The 'title' field is required." });

		const first = await host.callRoute("POST", "/reports", { user: ALICE, body: { title: "First" } });
		expect(first.status).toBe(201);
		const second = await host.callRoute("POST", "/reports", { user: ALICE, body: { title: "Second" } });
		expect(second.status).toBe(409);
		expect(second.body).toMatchObject({ code: "bug_reports.conflict" });
	});

	test("admins update workflow state and delete reports while other users are refused", async () => {
		const host = await startPlugin();
		const created = await host.callRoute("POST", "/reports", { user: ALICE, body: { title: "Broken cover" } });
		const report = (created.body as CreatedReport).report;

		await expect(host.callRoute("PATCH", `/reports/${report.id}`, { user: ALICE, body: { status: "closed" } })).rejects.toMatchObject({
			code: "plugin.route_forbidden",
		});
		const updated = await host.callRoute("PATCH", `/reports/${report.id}`, {
			user: ADMIN,
			body: { status: "resolved", adminNotes: "Fixed in 1.7" },
		});
		expect(updated.status).toBe(200);
		expect((updated.body as CreatedReport).report).toMatchObject({
			status: "resolved",
			adminNotes: "Fixed in 1.7",
			reportedBy: { userId: "alice" },
		});
		const summary = await host.callRoute("GET", "/reports/summary", { user: ADMIN });
		expect(summary.body).toMatchObject({ total: 1, resolved: 1 });

		const forbidden = await host.callRoute("DELETE", `/reports/${report.id}`, { user: BOB });
		expect(forbidden.status).toBe(403);
		expect(forbidden.body).toMatchObject({ code: "bug_reports.forbidden" });
		const removed = await host.callRoute("DELETE", `/reports/${report.id}`, { user: ADMIN });
		expect(removed.status).toBe(200);
	});
});
