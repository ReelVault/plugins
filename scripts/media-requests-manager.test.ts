import { describe, expect, test } from "bun:test";
import { createPluginTestHost } from "@reelvault/sdk/testing";
import type { MediaRequestsConfig } from "../plugins/media-requests/config";
import plugin from "../plugins/media-requests/index";
import { RequestConflictError, RequestPermissionError, RequestsManager } from "../plugins/media-requests/src/requests-manager";
import type { MediaRequestUser } from "../plugins/media-requests/types";

type Host = Parameters<NonNullable<typeof plugin.setup>>[0];

const alice: MediaRequestUser = { userId: "alice" };
const bob: MediaRequestUser = { userId: "bob" };

function config(overrides: Partial<MediaRequestsConfig> = {}): MediaRequestsConfig {
	return { autoApprove: false, notifyOnAvailable: false, maxActiveRequestsPerUser: 10, showDashboardSection: true, ...overrides };
}

describe("media request manager", () => {
	test("scopes the summary to one user when asked", async () => {
		const manager = new RequestsManager(createPluginTestHost(), config());
		await manager.createRequest({ title: "Alice title", mediaType: "movie" }, alice);
		await manager.createRequest({ title: "Bob title", mediaType: "movie" }, bob);

		expect(await manager.getSummary("alice")).toEqual({
			total: 1,
			pending: 1,
			approved: 0,
			inProgress: 0,
			available: 0,
			rejected: 0,
		});
		expect((await manager.getSummary()).total).toBe(2);
	});

	test("refuses a request above the active-request limit", async () => {
		const manager = new RequestsManager(createPluginTestHost(), config({ maxActiveRequestsPerUser: 1 }));
		await manager.createRequest({ title: "First", mediaType: "movie" }, alice);

		await expect(manager.createRequest({ title: "Second", mediaType: "movie" }, alice)).rejects.toBeInstanceOf(RequestConflictError);
	});

	test("refuses a duplicate title", async () => {
		const manager = new RequestsManager(createPluginTestHost(), config());
		await manager.createRequest({ title: "Only once", mediaType: "movie", year: 2020 }, alice);

		await expect(manager.createRequest({ title: "Only once", mediaType: "movie", year: 2020 }, bob)).rejects.toBeInstanceOf(
			RequestConflictError,
		);
	});

	test("registers the availability sync as a server-identified job with a server-assigned hourly trigger", async () => {
		const host = createPluginTestHost({
			capabilities: {
				declared: ["httpRoute", "storage", "jobs", "eventHandler", "notification", "providerAccess", "mediaRead", "metadataRead"],
				granted: ["httpRoute", "storage", "jobs", "eventHandler", "notification", "providerAccess", "mediaRead", "metadataRead"],
			},
			config: config(),
		});
		await plugin.setup(host as unknown as Host);

		expect(host.registeredTasks).toEqual([]);
		expect(host.registeredJobs).toHaveLength(1);
		const job = host.registeredJobs[0];
		expect(job?.title).toBe("Media requests sync");
		// The plugin supplies no name; the host assigns the job identity.
		expect(job?.name).toBeTruthy();
		expect(job?.name).not.toBe("media-requests-sync");
		expect(job?.triggers).toHaveLength(1);
		expect(job?.triggers?.[0]).toMatchObject({ type: "interval", intervalMinutes: 60 });
		// The plugin supplies no trigger id; the host assigns it.
		expect(job?.triggers?.[0]?.id).toBeTruthy();
		expect(job?.triggers?.[0]?.id).not.toBe("requests-sync-interval");
		if (!job?.name) throw new Error("sync job was not registered");
		expect(await host.runJob(job.name, {})).toBeUndefined();
	});

	test("refuses to delete another user's request", async () => {
		const manager = new RequestsManager(createPluginTestHost(), config());
		const request = await manager.createRequest({ title: "Mine", mediaType: "movie" }, alice);

		await expect(manager.deleteRequest(request.id, bob.userId)).rejects.toBeInstanceOf(RequestPermissionError);
	});
});
