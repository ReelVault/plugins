import { describe, expect, spyOn, test } from "bun:test";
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

function legacyRequest(id: string, title: string, createdAt: string): MediaRequest {
	return {
		id,
		title,
		mediaType: "movie",
		year: 1999,
		requestedBy: { userId: "alice", userName: "Alice" },
		status: "approved",
		createdAt,
		updatedAt: createdAt,
	};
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

	test("sweeps corrupt index ids before applying the storage cap", async () => {
		const host = createPluginTestHost();
		// The index is at the 1,500-id cap, but every id is stale (no entry
		// behind it): the sweep readRequests runs must free the cap before the
		// verdict, or this create is refused with a store that holds nothing.
		await host.storage.set(
			"media_requests_index",
			Array.from({ length: 1_500 }, (_, index) => `missing-${index}`),
		);
		const manager = new RequestsManager(host, config());

		const created = await manager.createRequest({ title: "Fresh title", mediaType: "movie" }, alice);

		expect(created.title).toBe("Fresh title");
		expect(await host.storage.get("media_requests_index")).toEqual([created.id]);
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

	test("refuses deletion without a requester id unless the caller is an admin", async () => {
		const manager = new RequestsManager(createPluginTestHost(), config());
		const request = await manager.createRequest({ title: "Mine", mediaType: "movie" }, alice);

		await expect(manager.deleteRequest(request.id)).rejects.toBeInstanceOf(RequestPermissionError);
		await expect(manager.deleteRequest(request.id, "")).rejects.toBeInstanceOf(RequestPermissionError);
		expect(await manager.getRequestById(request.id)).not.toBeNull();

		await expect(manager.deleteRequest(request.id, undefined, true)).resolves.toBeUndefined();
		expect(await manager.getRequestById(request.id)).toBeNull();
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

	test("migrates the valid legacy entries when another entry is malformed, reports it and shrinks the legacy value to the malformed entries", async () => {
		const host = createPluginTestHost();
		const first = legacyRequest("legacy-1", "First legacy", "2024-01-01T00:00:00.000Z");
		const second = legacyRequest("legacy-2", "Second legacy", "2024-01-02T00:00:00.000Z");
		const legacyValue: unknown[] = [first, { title: "no id" }, second];
		await host.storage.set("requests_list", legacyValue);
		const warn = spyOn(host.logger, "warn");
		const manager = new RequestsManager(host, config());

		expect((await manager.getAllRequests()).map((request) => request.id)).toEqual(["legacy-1", "legacy-2"]);
		expect(await host.storage.get("media_request_legacy-1")).toEqual(first);
		expect(await host.storage.get("media_request_legacy-2")).toEqual(second);
		// The malformed entry could not be migrated, so only it stays in the legacy value for inspection;
		// the migrated entries are gone from it, so a restart cannot replay the snapshot over newer writes.
		expect(await host.storage.get("requests_list")).toEqual([{ title: "no id" }]);
		expect(warn).toHaveBeenCalledTimes(1);

		await manager.getAllRequests();
		expect(warn).toHaveBeenCalledTimes(1);
	});

	test("a restart after a partial legacy migration does not replay the snapshot over newer writes", async () => {
		const host = createPluginTestHost();
		const first = legacyRequest("legacy-1", "First legacy", "2024-01-01T00:00:00.000Z");
		const second = legacyRequest("legacy-2", "Second legacy", "2024-01-02T00:00:00.000Z");
		await host.storage.set("requests_list", [first, { title: "no id" }, second]);

		const manager = new RequestsManager(host, config());
		expect((await manager.getAllRequests()).map((request) => request.id)).toEqual(["legacy-1", "legacy-2"]);
		await manager.updateRequestStatus("legacy-1", "available");
		await manager.deleteRequest("legacy-2", "alice");

		// A new manager is a restart: it must not re-set the migrated entries or re-merge their ids,
		// or the update would revert and the deleted request would be resurrected.
		const warn = spyOn(host.logger, "warn");
		const restarted = new RequestsManager(host, config());

		expect((await restarted.getRequestById("legacy-1"))?.status).toBe("available");
		expect(await restarted.getRequestById("legacy-2")).toBeNull();
		expect((await restarted.listRequests()).map((request) => request.id)).toEqual(["legacy-1"]);
		expect(await host.storage.get("requests_list")).toEqual([{ title: "no id" }]);
		expect(warn).not.toHaveBeenCalled();
	});

	test("keeps a non-array legacy value and warns instead of silently hiding it", async () => {
		const host = createPluginTestHost();
		await host.storage.set("requests_list", { broken: true });
		const warn = spyOn(host.logger, "warn");
		const manager = new RequestsManager(host, config());

		expect(await manager.getAllRequests()).toEqual([]);
		expect(await host.storage.get("requests_list")).toEqual({ broken: true });
		expect(warn).toHaveBeenCalledTimes(1);
	});

	test("retries an interrupted legacy migration on the next call", async () => {
		const host = createPluginTestHost();
		const first = legacyRequest("legacy-1", "First legacy", "2024-01-01T00:00:00.000Z");
		const second = legacyRequest("legacy-2", "Second legacy", "2024-01-02T00:00:00.000Z");
		await host.storage.set("requests_list", [first, second]);

		// Fail the migration after its first per-request write, then heal storage.
		const originalSet = host.storage.set.bind(host.storage);
		let injected = false;
		host.storage.set = (key: string, value: unknown): Promise<void> => {
			if (!injected && key === "media_request_legacy-2") {
				injected = true;
				return Promise.reject(new Error("injected storage failure"));
			}
			return originalSet(key, value);
		};
		const manager = new RequestsManager(host, config());

		await expect(manager.getAllRequests()).rejects.toThrow("injected storage failure");
		host.storage.set = originalSet;

		expect(await host.storage.get("requests_list")).toEqual([first, second]);
		expect((await manager.getAllRequests()).map((request) => request.id)).toEqual(["legacy-1", "legacy-2"]);
		expect(await host.storage.get("media_requests_index")).toEqual(["legacy-1", "legacy-2"]);
		expect(await host.storage.get("requests_list")).toBeUndefined();
	});

	test("refuses a new request when the storage index is full of valid requests", async () => {
		const host = createPluginTestHost();
		const fullIndex = Array.from({ length: 1_500 }, (_, index) => `req-${index}`);
		// Valid entries behind every id: the sweep frees nothing, so the cap still refuses.
		for (const [index, id] of fullIndex.entries())
			await host.storage.set(`media_request_${id}`, legacyRequest(id, `Title ${index}`, "2026-01-01T00:00:00.000Z"));
		await host.storage.set("media_requests_index", fullIndex);
		const manager = new RequestsManager(host, config());

		await expect(manager.createRequest({ title: "Over the cap", mediaType: "movie" }, alice)).rejects.toBeInstanceOf(RequestConflictError);
		await expect(manager.createRequest({ title: "Over the cap", mediaType: "movie" }, alice)).rejects.toThrow("storage is full");
		expect(await host.storage.get("media_requests_index")).toEqual(fullIndex);
		expect(await host.storage.list("media_request_")).toHaveLength(1_500);
	});

	test("marking a request that was deleted after the sync read it as available is a no-op, not a storage error", async () => {
		const manager = new RequestsManager(createPluginTestHost(), config());
		const request = await manager.createRequest({ title: "Race me", mediaType: "movie" }, alice);
		await manager.deleteRequest(request.id, alice.userId);

		await expect(manager.markAsAvailable(request, "meta-1")).resolves.toBeUndefined();
		expect(await manager.getRequestById(request.id)).toBeNull();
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

	test("route schema rejects oversized free-text fields before the handler runs", async () => {
		const host = createPluginTestHost({
			capabilities: {
				declared: ["httpRoute", "storage", "jobs", "eventHandler", "notification", "providerAccess", "mediaRead", "metadataRead"],
				granted: ["httpRoute", "storage", "jobs", "eventHandler", "notification", "providerAccess", "mediaRead", "metadataRead"],
			},
			config: config({ autoApprove: true }),
		});
		await plugin.setup(host as unknown as Host);
		const user = { id: "alice", role: "user", profileId: "alice-profile" };

		for (const body of [
			{ title: "x".repeat(501), mediaType: "movie" },
			{ title: "Ok", mediaType: "movie", overview: "x".repeat(5_001) },
			{ title: "Ok", mediaType: "movie", notes: "x".repeat(5_001) },
			{ title: "Ok", mediaType: "movie", providerId: "x".repeat(257) },
			{ title: "Ok", mediaType: "movie", externalId: "x".repeat(257) },
			{ title: "Ok", mediaType: "movie", tmdbId: "x".repeat(257) },
			{ title: "Ok", mediaType: "movie", imdbId: "x".repeat(257) },
			{ title: "Ok", mediaType: "movie", posterPath: "x".repeat(2_049) },
			{ title: "Ok", mediaType: "movie", requestedByName: "x".repeat(501) },
			{ title: "Ok", mediaType: "movie", requestedByName: "x".repeat(100_000) },
		]) {
			await expect(host.callRoute("POST", "/requests", { user, body })).rejects.toMatchObject({
				code: "plugin.route_request_invalid",
			});
		}

		const accepted = await host.callRoute("POST", "/requests", {
			user,
			body: {
				title: "x".repeat(500),
				mediaType: "movie",
				overview: "x".repeat(5_000),
				notes: "x".repeat(5_000),
				providerId: "x".repeat(256),
				externalId: "x".repeat(256),
				tmdbId: "x".repeat(256),
				imdbId: "x".repeat(256),
				posterPath: "x".repeat(2_048),
				requestedByName: "x".repeat(500),
			},
		});
		expect(accepted.status).toBe(201);
	});

	test("route schemas bound search text, provider ids and query enums", async () => {
		const host = createPluginTestHost({
			capabilities: {
				declared: ["httpRoute", "storage", "jobs", "eventHandler", "notification", "providerAccess", "mediaRead", "metadataRead"],
				granted: ["httpRoute", "storage", "jobs", "eventHandler", "notification", "providerAccess", "mediaRead", "metadataRead"],
			},
			config: config(),
		});
		await plugin.setup(host as unknown as Host);
		const user = { id: "alice", role: "user", profileId: "alice-profile" };

		for (const [path, query] of [
			["/search", { query: "x".repeat(501), mediaType: "movie" }],
			["/search", { query: "Ok", mediaType: "bogus" }],
			["/details", { providerId: "x".repeat(257), externalId: "1", mediaType: "movie" }],
			["/seasons", { providerId: "tmdb", externalId: "x".repeat(257), seasonNumber: "1" }],
			["/discover", { category: "bogus" }],
		] as const) {
			await expect(host.callRoute("GET", path, { user, query })).rejects.toMatchObject({
				code: "plugin.route_request_invalid",
			});
		}

		const accepted = await host.callRoute("GET", "/search", {
			user,
			query: { query: "x".repeat(500), mediaType: "movie" },
		});
		expect(accepted.status).toBe(200);
	});

	test("scopes the external-id duplicate check to its provider", async () => {
		const manager = new RequestsManager(createPluginTestHost(), config());
		await manager.createRequest({ title: "Provider A title", mediaType: "movie", providerId: "provider-a", externalId: "42" }, alice);

		// The same external id under another provider names a different title.
		const other = await manager.createRequest(
			{ title: "Provider B title", mediaType: "movie", providerId: "provider-b", externalId: "42" },
			bob,
		);
		expect(other.providerId).toBe("provider-b");

		await expect(
			manager.createRequest({ title: "Another title", mediaType: "movie", providerId: "provider-a", externalId: "42" }, bob),
		).rejects.toBeInstanceOf(RequestConflictError);
	});

	test("skips malformed stored requests instead of crashing the user-scoped list", async () => {
		const host = createPluginTestHost();
		const first = legacyRequest("legacy-1", "First legacy", "2024-01-01T00:00:00.000Z");
		const second = legacyRequest("legacy-2", "Second legacy", "2024-01-02T00:00:00.000Z");
		const shallow: Record<string, unknown> = { id: "shallow" };
		const noUserId: Record<string, unknown> = {
			...legacyRequest("bad-user", "Bad user", "2024-01-03T00:00:00.000Z"),
			requestedBy: { userName: "No Id" },
		};
		const badStatus: Record<string, unknown> = {
			...legacyRequest("bad-status", "Bad status", "2024-01-04T00:00:00.000Z"),
			status: "bogus",
		};
		await host.storage.set("requests_list", [first, shallow, noUserId, badStatus, second]);
		const manager = new RequestsManager(host, config());

		expect((await manager.listRequests({ userId: "alice" })).map((request) => request.id)).toEqual(["legacy-2", "legacy-1"]);
		expect(await manager.getSummary("alice")).toMatchObject({ total: 2, approved: 2 });
		expect(await host.storage.get("requests_list")).toEqual([shallow, noUserId, badStatus]);
	});

	test("route params schema refuses ids that cannot be storage keys before the handler runs", async () => {
		const host = createPluginTestHost({
			capabilities: {
				declared: ["httpRoute", "storage", "jobs", "eventHandler", "notification", "providerAccess", "mediaRead", "metadataRead"],
				granted: ["httpRoute", "storage", "jobs", "eventHandler", "notification", "providerAccess", "mediaRead", "metadataRead"],
			},
			config: config(),
		});
		await plugin.setup(host as unknown as Host);
		const user = { id: "alice", role: "user", profileId: "alice-profile" };
		const admin = { id: "admin", role: "admin", profileId: "admin-profile" };
		const longId = "x".repeat(200);

		for (const path of ["/requests/bad%2Fid", "/requests/bad id", `/requests/${longId}`]) {
			await expect(host.callRoute("PATCH", path, { user: admin, body: { status: "approved" } })).rejects.toMatchObject({
				code: "plugin.route_request_invalid",
			});
			await expect(host.callRoute("DELETE", path, { user })).rejects.toMatchObject({
				code: "plugin.route_request_invalid",
			});
		}

		// A well-formed id still reaches the lookup and answers 404 when absent.
		const missing = await host.callRoute("DELETE", "/requests/does-not-exist-123", { user });
		expect(missing.status).toBe(404);
	});

	test("drops corrupt and dangling ids from the index when they are met on read", async () => {
		const host = createPluginTestHost();
		const manager = new RequestsManager(host, config());
		const valid = await manager.createRequest({ title: "Valid", mediaType: "movie" }, alice);

		// A malformed value under its per-request key: invisible to reads, but its
		// id must not squat in the index (and against the stored-requests cap) forever.
		await host.storage.set("media_request_corrupt-1", { id: "corrupt-1" });
		await host.storage.set("media_requests_index", [valid.id, "corrupt-1"]);

		expect((await manager.listRequests()).map((request) => request.id)).toEqual([valid.id]);
		expect(await host.storage.get("media_requests_index")).toEqual([valid.id]);

		// The single-read path cleans up too.
		await host.storage.set("media_request_corrupt-1", { id: "corrupt-1" });
		await host.storage.set("media_requests_index", [valid.id, "corrupt-1"]);
		expect(await manager.getRequestById("corrupt-1")).toBeNull();
		expect(await host.storage.get("media_requests_index")).toEqual([valid.id]);

		// An id in the index whose key is gone is dropped on the next indexed read.
		await host.storage.set("media_requests_index", [valid.id, "ghost-1"]);
		expect((await manager.getAllRequests()).map((request) => request.id)).toEqual([valid.id]);
		expect(await host.storage.get("media_requests_index")).toEqual([valid.id]);
	});

	test("rebuilds a corrupt or wiped index from the per-request keys instead of orphaning every request", async () => {
		const host = createPluginTestHost();
		const manager = new RequestsManager(host, config());
		const first = await manager.createRequest({ title: "First", mediaType: "movie" }, alice);
		const second = await manager.createRequest({ title: "Second", mediaType: "movie" }, bob);

		await host.storage.set("media_requests_index", "corrupt");
		expect((await manager.getAllRequests()).map((request) => request.id).toSorted()).toEqual([first.id, second.id].toSorted());
		let rebuilt: unknown = await host.storage.get("media_requests_index");
		expect(rebuilt).toHaveLength(2);
		expect(rebuilt).toContain(first.id);
		expect(rebuilt).toContain(second.id);

		// An empty index is rebuilt the same way; a wiped one (missing key) too.
		await host.storage.set("media_requests_index", []);
		expect((await manager.getAllRequests()).map((request) => request.id)).toHaveLength(2);
		rebuilt = await host.storage.get("media_requests_index");
		expect(rebuilt).toHaveLength(2);

		await host.storage.delete("media_requests_index");
		expect((await manager.getAllRequests()).map((request) => request.id)).toHaveLength(2);
		expect(await host.storage.get("media_requests_index")).toHaveLength(2);
	});

	test("a rebuild merges with a concurrent create instead of overwriting its id", async () => {
		const host = createPluginTestHost();
		const manager = new RequestsManager(host, config());
		const existing = await manager.createRequest({ title: "Existing", mediaType: "movie" }, alice);
		const concurrent = legacyRequest("concurrent-1", "Concurrent", "2024-01-01T00:00:00.000Z");
		await host.storage.set("media_request_concurrent-1", concurrent);
		await host.storage.set("media_requests_index", []);

		const originalList = host.storage.list.bind(host.storage);
		let injected = false;
		host.storage.list = async (prefix?: string) => {
			const keys = await originalList(prefix);
			// The rebuild has just listed its keys; a create now appends its id before the rebuild persists.
			if (!injected && prefix === "media_request_") {
				injected = true;
				await host.storage.update("media_requests_index", (current) => [
					...(Array.isArray(current) ? current.filter((id): id is string => typeof id === "string") : []),
					"concurrent-1",
				]);
			}
			return keys;
		};

		await manager.getAllRequests();
		host.storage.list = originalList;

		expect(await host.storage.get("media_requests_index")).toContain("concurrent-1");
		// The next read goes through the merged index, so the concurrent request is visible.
		expect((await manager.getAllRequests()).map((request) => request.id).toSorted()).toEqual([existing.id, "concurrent-1"].toSorted());
	});

	test("caps a rebuilt index deterministically to the newest requests", async () => {
		const host = createPluginTestHost();
		const total = 1_502;
		for (let index = 0; index < total; index += 1) {
			const id = `cap-${index}`;
			const createdAt = new Date(Date.UTC(2020, 0, 1) + index * 1_000).toISOString();
			await host.storage.set(`media_request_${id}`, legacyRequest(id, `Title ${index}`, createdAt));
		}
		await host.storage.set("media_requests_index", "corrupt");
		const manager = new RequestsManager(host, config());

		const listed = await manager.getAllRequests();

		expect(listed).toHaveLength(1_500);
		const ids = listed.map((request) => request.id);
		// The two oldest requests are the ones dropped, regardless of the host's key order.
		expect(ids).not.toContain("cap-0");
		expect(ids).not.toContain("cap-1");
		expect(ids).toContain("cap-1501");
		const index = (await host.storage.get("media_requests_index")) as string[];
		expect(index).toHaveLength(1_500);
		expect(new Set(index)).toEqual(new Set(ids));
	});
});
