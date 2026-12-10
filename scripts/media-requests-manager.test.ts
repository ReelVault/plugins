import { describe, expect, test } from "bun:test";
import { createPluginTestHost } from "@reelvault/sdk/testing";
import type { MediaRequestsConfig } from "../plugins/media-requests/config";
import { RequestConflictError, RequestPermissionError, RequestsManager } from "../plugins/media-requests/src/requests-manager";
import type { MediaRequestUser } from "../plugins/media-requests/types";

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

	test("refuses to delete another user's request", async () => {
		const manager = new RequestsManager(createPluginTestHost(), config());
		const request = await manager.createRequest({ title: "Mine", mediaType: "movie" }, alice);

		await expect(manager.deleteRequest(request.id, bob.userId)).rejects.toBeInstanceOf(RequestPermissionError);
	});
});
