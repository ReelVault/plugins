import { describe, expect, test } from "bun:test";
import { createPluginTestHost } from "@reelvault/sdk/testing";
import type { MediaRequestsConfig } from "../plugins/media-requests/config";
import plugin from "../plugins/media-requests/index";
import { RequestConflictError, RequestPermissionError, RequestsManager } from "../plugins/media-requests/src/requests-manager";
import type { MediaRequest, MediaRequestUser } from "../plugins/media-requests/types";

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

	test("keeps working past the number of requests that overflowed one storage value", async () => {
		const host = createPluginTestHost();
		const manager = new RequestsManager(host, config({ autoApprove: true, maxActiveRequestsPerUser: 100 }));
		// 120 requests with a long overview each: as one stored value this is far
		// past the host's 64 KiB per-value limit, which used to fail creation.
		const overview = "x".repeat(600);
		const created: MediaRequest[] = [];
		for (let index = 0; index < 120; index += 1) {
			created.push(
				await manager.createRequest(
					{ title: `Long overview title ${index}`, mediaType: "movie", year: 2000 + (index % 25), overview, notes: `note ${index}` },
					{ userId: `user-${index}` },
				),
			);
		}

		expect((await manager.listRequests()).length).toBe(120);
		expect(await host.storage.get("requests_list")).toBeUndefined();
		expect(await host.storage.get(`media_request_${created[0]?.id}`)).toBeDefined();

		// Growing writes still work once the list is large.
		const first = created[0];
		if (!first) throw new Error("expected a created request");
		await manager.markAsAvailable(first, "meta-1");
		expect((await manager.getRequestById(first.id))?.status).toBe("available");
		const second = created[1];
		if (!second) throw new Error("expected a created request");
		const updated = await manager.updateRequestStatus(second.id, "in_progress");
		expect(updated.status).toBe("in_progress");
		await manager.deleteRequest(second.id, "user-1");
		expect(await manager.getRequestById(second.id)).toBeNull();
	});

	test("moves requests kept in the legacy single value into per-request keys on first use", async () => {
		const host = createPluginTestHost();
		const now = new Date().toISOString();
		const legacy: MediaRequest = {
			id: "legacy-1",
			title: "Legacy title",
			mediaType: "movie",
			year: 1999,
			requestedBy: { userId: "alice", userName: "Alice" },
			status: "approved",
			createdAt: now,
			updatedAt: now,
		};
		await host.storage.set("requests_list", [legacy]);
		const manager = new RequestsManager(host, config());

		expect(await manager.getRequestById("legacy-1")).toEqual(legacy);
		expect(await host.storage.get("requests_list")).toBeUndefined();
		expect(await host.storage.get("media_request_legacy-1")).toEqual(legacy);
		expect((await manager.listRequests()).map((request) => request.id)).toEqual(["legacy-1"]);
	});

	test("coming-soon exposes only the shelf fields, never who asked or their notes", async () => {
		const host = createPluginTestHost({
			capabilities: {
				declared: ["httpRoute", "storage", "jobs", "eventHandler", "notification", "providerAccess", "mediaRead", "metadataRead"],
				granted: ["httpRoute", "storage", "jobs", "eventHandler", "notification", "providerAccess", "mediaRead", "metadataRead"],
			},
			config: config({ autoApprove: true }),
		});
		await plugin.setup(host as unknown as Host);
		const manager = new RequestsManager(host, config({ autoApprove: true }));
		await manager.createRequest(
			{
				title: "Shelf movie",
				mediaType: "movie",
				year: 2024,
				providerId: "tmdb",
				externalId: "42",
				posterPath: "/poster.jpg",
				overview: "secret overview",
				notes: "secret note",
			},
			{ userId: "alice", profileId: "alice-profile", userName: "Alice Secretname" },
		);

		const response = await host.callRoute("GET", "/coming-soon", { user: { id: "bob", role: "user", profileId: "bob-profile" } });
		expect(response.status).toBe(200);
		const body = response.body as { enabled: boolean; items: Array<Record<string, unknown>> };
		expect(body.enabled).toBe(true);
		expect(body.items).toHaveLength(1);
		const item = body.items[0];
		if (!item) throw new Error("expected a coming-soon item");
		expect(Object.keys(item).toSorted()).toEqual(
			["externalId", "id", "mediaType", "posterPath", "providerId", "status", "title", "year"].toSorted(),
		);
		expect(item).toMatchObject({ title: "Shelf movie", year: 2024, posterPath: "/poster.jpg", status: "approved" });
		const serialized = JSON.stringify(body);
		expect(serialized).not.toContain("alice");
		expect(serialized).not.toContain("Alice Secretname");
		expect(serialized).not.toContain("secret note");
		expect(serialized).not.toContain("secret overview");
		expect(serialized).not.toContain("requestedBy");
	});
});
