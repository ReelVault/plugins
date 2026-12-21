import { describe, expect, spyOn, test } from "bun:test";

import { createPluginTestHost } from "@reelvault/sdk/testing";

import type { CommunityMarkersConfig } from "./config";
import plugin from "./index";
import type { Viewer, VoteRules } from "./src/moderation";
import { MAX_SEGMENTS_PER_FILE, MAX_SEGMENTS_PER_USER_TOTAL } from "./src/segment-store";

const DEFAULT_RULES: VoteRules = { approvalThreshold: 1, autoApprove: false, downvotesToHide: 2, rejectionThreshold: -2 };
const FILE = "file-1";
const AUTHOR: Viewer = { id: "author", role: "user" };
const VIEWER: Viewer = { id: "viewer", role: "user" };
const ADMIN: Viewer = { id: "admin", role: "admin" };

type Host = Parameters<NonNullable<typeof plugin.setup>>[0];
type Route = Parameters<Host["routes"]["register"]>[0];
type RouteRequest = Parameters<Route["handler"]>[0];

interface SegmentBody {
	id: string;
	status: string;
	score: number;
	startSeconds: number;
	endSeconds: number;
	label?: string;
	userVote: number;
}

interface ErrorBody {
	code: string;
}

async function startService(rules: Partial<VoteRules> = {}, durationMs = 60_000) {
	const config: CommunityMarkersConfig = { ...DEFAULT_RULES, ...rules };
	const host = createPluginTestHost({ ...config });
	host.setMediaFile({ id: FILE, metadataId: "meta-1", fileName: "file-1.mkv", available: true, durationMs });

	const synced: Array<{ mediaFileId: string; markers: unknown[] }> = [];
	const setMarkers = host.markers.set.bind(host.markers);
	Object.assign(host.markers, {
		set: (mediaFileId: string, markers: Parameters<typeof host.markers.set>[1]) => {
			synced.push({ mediaFileId, markers: [...markers] });
			return setMarkers(mediaFileId, markers);
		},
	});

	await plugin.setup(host as unknown as Host);
	return { host, routes: host.registeredRoutes, synced };
}

type Service = Awaited<ReturnType<typeof startService>>;

async function call(
	service: Service,
	method: string,
	path: string,
	request: { user: Viewer; query?: Record<string, string>; body?: unknown },
): Promise<{ status: number; body: unknown }> {
	const route = service.routes.find((candidate) => candidate.method === method && candidate.path === path);
	if (!route) throw new Error(`${method} ${path} is not registered`);

	const routeRequest: RouteRequest = {
		params: {},
		query: request.query ?? {},
		headers: {},
		body: request.body,
		user: request.user,
	};
	const response = await route.handler(routeRequest);
	return { status: response.status ?? 200, body: response.body };
}

function submitBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return { mediaFileId: FILE, type: "intro", startSeconds: 0, endSeconds: 30, ...overrides };
}

function submit(service: Service, user: Viewer = AUTHOR, overrides: Record<string, unknown> = {}) {
	return call(service, "POST", "/segments", { user, body: submitBody(overrides) });
}

async function submitId(service: Service, user: Viewer = AUTHOR, overrides: Record<string, unknown> = {}): Promise<string> {
	const response = await submit(service, user, overrides);
	if (response.status !== 201) throw new Error(`submit failed with ${response.status}: ${JSON.stringify(response.body)}`);
	return (response.body as SegmentBody).id;
}

function vote(service: Service, user: Viewer, id: string, value: 1 | -1 | 0) {
	return call(service, "POST", "/segments/vote", { user, query: { id, mediaFileId: FILE }, body: { value } });
}

function legacySegment(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id,
		mediaFileId: FILE,
		type: "intro",
		startSeconds: 0,
		endSeconds: 30,
		submittedByUserId: AUTHOR.id,
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		upvotes: [],
		downvotes: [],
		score: 0,
		status: "pending",
		...overrides,
	};
}

describe("community markers submission rules", () => {
	test("a new submission stays pending with no seeded self-upvote when autoApprove is off", async () => {
		const service = await startService();

		const response = await submit(service);

		expect(response.status).toBe(201);
		expect(response.body).toEqual(
			expect.objectContaining({
				status: "pending",
				score: 0,
				userVote: 0,
			}),
		);
		expect(service.synced).toEqual([]);
	});

	test("the author cannot vote on their own segment and only another user's upvote approves it", async () => {
		const service = await startService();
		const id = await submitId(service);

		const selfVote = await vote(service, AUTHOR, id, 1);
		expect(selfVote.status).toBe(403);
		expect((selfVote.body as ErrorBody).code).toBe("segment.self_vote");

		const upvote = await vote(service, VIEWER, id, 1);
		expect(upvote.status).toBe(200);
		expect(upvote.body).toEqual(expect.objectContaining({ status: "approved", score: 1 }));
		expect(service.synced.at(-1)?.markers).toHaveLength(1);
	});

	test("a rejected segment returns to pending below the approval threshold and approves only at it", async () => {
		const service = await startService({ downvotesToHide: 10 });
		const id = await submitId(service);
		const other: Viewer = { id: "other", role: "user" };
		const third: Viewer = { id: "third", role: "user" };

		await vote(service, VIEWER, id, -1);
		const rejected = await vote(service, other, id, -1);
		expect(rejected.body).toEqual(expect.objectContaining({ status: "rejected", score: -2 }));

		// Removing one downvote lifts the score above the rejection threshold (-1 > -2)
		// but still below the approval threshold (1): pending, not approved.
		const recovered = await vote(service, VIEWER, id, 0);
		expect(recovered.body).toEqual(expect.objectContaining({ status: "pending", score: -1 }));

		const stillPending = await vote(service, VIEWER, id, 1);
		expect(stillPending.body).toEqual(expect.objectContaining({ status: "pending", score: 0 }));

		const approved = await vote(service, third, id, 1);
		expect(approved.body).toEqual(expect.objectContaining({ status: "approved", score: 1 }));
	});

	test("autoApprove approves a new submission immediately without a self-vote", async () => {
		const service = await startService({ autoApprove: true });

		const response = await submit(service);

		expect(response.status).toBe(201);
		expect(response.body).toEqual(expect.objectContaining({ status: "approved", score: 0, userVote: 0 }));
		expect(service.synced.at(-1)?.markers).toHaveLength(1);
	});
});

describe("community markers input validation", () => {
	test("rejects non-finite segment times instead of storing values that serialize to null", async () => {
		const service = await startService();

		for (const overrides of [
			{ startSeconds: Number.NaN, endSeconds: 30 },
			{ startSeconds: 0, endSeconds: Number.POSITIVE_INFINITY },
			{ startSeconds: Number.NEGATIVE_INFINITY, endSeconds: 1 },
		]) {
			const response = await submit(service, AUTHOR, overrides);
			expect(response.status).toBe(400);
			expect((response.body as ErrorBody).code).toBe("segment.invalid");
		}
		expect(await service.host.storage.list("segment.")).toEqual([]);
	});

	test("rejects negative, reversed and over-duration ranges, but accepts the exact duration boundary", async () => {
		const service = await startService({}, 60_000);

		for (const overrides of [
			{ startSeconds: -1, endSeconds: 10 },
			{ startSeconds: 10, endSeconds: 10 },
			{ startSeconds: 20, endSeconds: 10 },
			{ startSeconds: 0, endSeconds: 60.01 },
			{ type: "highlight", startSeconds: 60.01, endSeconds: 60.01 },
		]) {
			const response = await submit(service, AUTHOR, overrides);
			expect(response.status).toBe(400);
			expect((response.body as ErrorBody).code).toBe("segment.range_invalid");
		}

		const boundary = await submit(service, AUTHOR, { startSeconds: 0, endSeconds: 60 });
		expect(boundary.status).toBe(201);
		const highlight = await submit(service, AUTHOR, { type: "highlight", startSeconds: 60, endSeconds: 60 });
		expect(highlight.status).toBe(201);
	});

	test("caps label length", async () => {
		const service = await startService();

		const tooLong = await submit(service, AUTHOR, { label: "a".repeat(201) });
		expect(tooLong.status).toBe(400);
		expect((tooLong.body as ErrorBody).code).toBe("segment.label_too_long");

		const atLimit = await submit(service, AUTHOR, { label: "a".repeat(200) });
		expect(atLimit.status).toBe(201);
		expect((atLimit.body as SegmentBody).label).toBe("a".repeat(200));
	});

	test("admin edits reject non-finite or out-of-range values without corrupting the stored segment", async () => {
		const service = await startService();
		const id = await submitId(service);

		const invalid = await call(service, "PATCH", "/admin/segments", {
			user: ADMIN,
			query: { id, mediaFileId: FILE },
			body: { startSeconds: 0, endSeconds: Number.POSITIVE_INFINITY },
		});
		expect(invalid.status).toBe(400);
		expect((invalid.body as ErrorBody).code).toBe("segment.invalid");

		const outOfRange = await call(service, "PATCH", "/admin/segments", {
			user: ADMIN,
			query: { id, mediaFileId: FILE },
			body: { startSeconds: 0, endSeconds: 61 },
		});
		expect(outOfRange.status).toBe(400);
		expect((outOfRange.body as ErrorBody).code).toBe("segment.range_invalid");

		const listed = await call(service, "GET", "/segments", { user: AUTHOR, query: { mediaFileId: FILE } });
		const segment = (listed.body as SegmentBody[]).find((candidate) => candidate.id === id);
		expect(segment).toEqual(expect.objectContaining({ startSeconds: 0, endSeconds: 30 }));
	});

	test("malformed mediaFileId returns a segment validation error on every storage-backed route", async () => {
		const service = await startService();
		const id = await submitId(service);
		for (const mediaFileId of ["bad/id", "a".repeat(200)]) {
			const responses = [
				await call(service, "GET", "/segments", { user: VIEWER, query: { mediaFileId } }),
				await call(service, "POST", "/segments/vote", { user: VIEWER, query: { id, mediaFileId }, body: { value: 1 } }),
				await call(service, "DELETE", "/segments", { user: AUTHOR, query: { id, mediaFileId } }),
				await call(service, "PATCH", "/admin/segments", {
					user: ADMIN,
					query: { id, mediaFileId },
					body: { status: "approved" },
				}),
				await call(service, "DELETE", "/admin/segments", { user: ADMIN, query: { id, mediaFileId } }),
			];
			for (const response of responses) {
				expect(response.status).toBe(400);
				expect((response.body as ErrorBody).code).toBe("segment.invalid");
			}
		}
	});

	test("accepts a mediaFileId up to the effective key capacity and rejects one character longer", async () => {
		const service = await startService();

		const accepted = await call(service, "GET", "/segments", {
			user: VIEWER,
			query: { mediaFileId: "a".repeat(113) },
		});
		expect(accepted.status).toBe(200);
		expect(accepted.body).toEqual([]);

		const rejected = await call(service, "GET", "/segments", {
			user: VIEWER,
			query: { mediaFileId: "a".repeat(114) },
		});
		expect(rejected.status).toBe(400);
		expect((rejected.body as ErrorBody).code).toBe("segment.invalid");
	});

	test("route schemas reject malformed ids, labels, times and filters before the handlers run", async () => {
		const service = await startService();

		const rejected: Array<() => Promise<unknown>> = [
			() => service.host.callRoute("GET", "/segments", { user: VIEWER, query: { mediaFileId: "bad/id" } }),
			() => service.host.callRoute("GET", "/segments", { user: VIEWER, query: { mediaFileId: "a".repeat(114) } }),
			() =>
				service.host.callRoute("POST", "/segments", {
					user: AUTHOR,
					body: submitBody({ label: "a".repeat(201) }),
				}),
			() => service.host.callRoute("POST", "/segments", { user: AUTHOR, body: submitBody({ type: "bogus" }) }),
			() =>
				service.host.callRoute("POST", "/segments", {
					user: AUTHOR,
					body: submitBody({ startSeconds: Number.NaN, endSeconds: 30 }),
				}),
			() =>
				service.host.callRoute("POST", "/segments/vote", {
					user: VIEWER,
					query: { id: "bad id", mediaFileId: FILE },
					body: { value: 1 },
				}),
			() => service.host.callRoute("GET", "/admin/segments", { user: ADMIN, query: { limit: "not-a-number" } }),
		];
		for (const makeRequest of rejected) {
			await expect(makeRequest()).rejects.toMatchObject({ code: "plugin.route_request_invalid" });
		}

		const accepted = await service.host.callRoute("POST", "/segments", {
			user: AUTHOR,
			body: submitBody({ label: "a".repeat(200) }),
		});
		expect(accepted.status).toBe(201);
	});
});

describe("community markers storage caps and layout", () => {
	test("stores each segment in its own key and no longer writes the single array key", async () => {
		const service = await startService();

		await submitId(service);
		await submitId(service);

		expect(await service.host.storage.list("segment.")).toHaveLength(2);
		expect(await service.host.storage.get(`media_segments_${FILE}`)).toBeUndefined();
	});

	test("caps submissions per user and per media file", async () => {
		const service = await startService();

		for (let index = 0; index < 50; index++) {
			const response = await submit(service, AUTHOR);
			expect(response.status).toBe(201);
		}
		const overUserCap = await submit(service, AUTHOR);
		expect(overUserCap.status).toBe(409);
		expect((overUserCap.body as ErrorBody).code).toBe("segment.limit_reached");

		const users = ["u-1", "u-2", "u-3"];
		for (const userId of users) {
			for (let index = 0; index < 50; index++) {
				const response = await submit(service, { id: userId, role: "user" });
				expect(response.status).toBe(201);
			}
		}
		const atFileCap = await submit(service, { id: "u-4", role: "user" });
		expect(atFileCap.status).toBe(409);
		expect((atFileCap.body as ErrorBody).code).toBe("segment.limit_reached");
	});

	test("caps a user's total submissions across different media files", async () => {
		const service = await startService();
		for (let fileIndex = 0; fileIndex < 10; fileIndex++) {
			const fileId = `file-total-${fileIndex}`;
			service.host.setMediaFile({
				id: fileId,
				metadataId: `meta-${fileIndex}`,
				fileName: `${fileId}.mkv`,
				available: true,
				durationMs: 60_000,
			});
			for (let index = 0; index < 50; index++) {
				const response = await call(service, "POST", "/segments", {
					user: AUTHOR,
					body: { mediaFileId: fileId, type: "intro", startSeconds: 0, endSeconds: 30 },
				});
				expect(response.status).toBe(201);
			}
		}
		const eleventhFile = "file-total-10";
		service.host.setMediaFile({
			id: eleventhFile,
			metadataId: "meta-10",
			fileName: "file-total-10.mkv",
			available: true,
			durationMs: 60_000,
		});

		const overTotal = await call(service, "POST", "/segments", {
			user: AUTHOR,
			body: { mediaFileId: eleventhFile, type: "intro", startSeconds: 0, endSeconds: 30 },
		});
		expect(overTotal.status).toBe(409);
		expect((overTotal.body as ErrorBody).code).toBe("segment.limit_reached");
	});
});

describe("community markers admin pagination", () => {
	test("returns a bounded page with total count so clients can page through every segment", async () => {
		const service = await startService();
		const ids = [await submitId(service), await submitId(service, VIEWER), await submitId(service, { id: "third", role: "user" })];

		const first = await call(service, "GET", "/admin/segments", { user: ADMIN, query: { limit: "1", offset: "0" } });
		const firstBody = first.body as { segments: SegmentBody[]; total: number; limit: number; offset: number; hasMore: boolean };
		expect(first.status).toBe(200);
		expect(firstBody).toEqual(expect.objectContaining({ total: 3, limit: 1, offset: 0, hasMore: true }));
		expect(firstBody.segments).toHaveLength(1);

		const collected: string[] = [];
		for (let offset = 0; offset < 3; offset++) {
			const page = await call(service, "GET", "/admin/segments", { user: ADMIN, query: { limit: "1", offset: String(offset) } });
			const body = page.body as { segments: SegmentBody[]; hasMore: boolean };
			collected.push(...body.segments.map((segment) => segment.id));
			if (offset < 2) expect(body.hasMore).toBe(true);
			else expect(body.hasMore).toBe(false);
		}
		expect(collected.toSorted()).toEqual(ids.toSorted());
	});

	test("migrates a legacy per-file segment array into per-segment keys on read", async () => {
		const service = await startService();
		const legacySegment = {
			id: "legacy-1",
			mediaFileId: FILE,
			type: "intro",
			startSeconds: 0,
			endSeconds: 30,
			submittedByUserId: AUTHOR.id,
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
			upvotes: [VIEWER.id],
			downvotes: [],
			score: 1,
			status: "approved",
		};
		await service.host.storage.set(`media_segments_${FILE}`, [legacySegment]);

		const listed = await call(service, "GET", "/segments", { user: VIEWER, query: { mediaFileId: FILE } });

		expect(listed.status).toBe(200);
		expect((listed.body as SegmentBody[]).map((segment) => segment.id)).toEqual(["legacy-1"]);
		expect(await service.host.storage.get(`media_segments_${FILE}`)).toBeUndefined();
		expect(await service.host.storage.list("segment.")).toHaveLength(1);
	});

	test("migrates a legacy entry whose file-index key is dangling instead of deleting the legacy key", async () => {
		const service = await startService();
		const legacyEntry = legacySegment("legacy-dangling");
		const key = `segment.${String(Date.parse("2026-01-01T00:00:00.000Z")).padStart(15, "0")}.legacy-dangling`;
		await service.host.storage.set(`segments.${FILE}`, [key]);
		await service.host.storage.set(`media_segments_${FILE}`, [legacyEntry]);

		const listed = await call(service, "GET", "/segments", { user: VIEWER, query: { mediaFileId: FILE } });

		expect(listed.status).toBe(200);
		expect((listed.body as SegmentBody[]).map((segment) => segment.id)).toEqual(["legacy-dangling"]);
		expect(await service.host.storage.get(key)).toEqual(expect.objectContaining({ id: "legacy-dangling" }));
		expect(await service.host.storage.get(`media_segments_${FILE}`)).toBeUndefined();
	});

	test("keeps a non-array legacy value and logs one warning instead of deleting it", async () => {
		const service = await startService();
		const legacyValue = { broken: true };
		await service.host.storage.set(`media_segments_${FILE}`, legacyValue);
		const warn = spyOn(service.host.logger, "warn");

		const first = await call(service, "GET", "/segments", { user: VIEWER, query: { mediaFileId: FILE } });
		const second = await call(service, "GET", "/segments", { user: VIEWER, query: { mediaFileId: FILE } });

		expect(first.status).toBe(200);
		expect(second.status).toBe(200);
		expect(second.body).toEqual([]);
		expect(await service.host.storage.get(`media_segments_${FILE}`)).toEqual(legacyValue);
		expect(warn).toHaveBeenCalledTimes(1);
	});

	test("retains the legacy key and warns when legacy entries exceed the per-file cap", async () => {
		const service = await startService();
		const fileIndex = Array.from({ length: MAX_SEGMENTS_PER_FILE }, (_, index) => `segment.pad-${index}`);
		await service.host.storage.set(`segments.${FILE}`, fileIndex);
		const legacyValue = [legacySegment("legacy-over-cap")];
		await service.host.storage.set(`media_segments_${FILE}`, legacyValue);
		const warn = spyOn(service.host.logger, "warn");

		const listed = await call(service, "GET", "/segments", { user: VIEWER, query: { mediaFileId: FILE } });

		expect(listed.status).toBe(200);
		expect(await service.host.storage.get(`media_segments_${FILE}`)).toEqual(legacyValue);
		expect(await service.host.storage.get(`segments.${FILE}`)).toEqual(fileIndex);
		expect(warn).toHaveBeenCalled();
	});

	test("retains the legacy key and warns when the per-user total cap skips migration", async () => {
		const service = await startService();
		const userIndex = Array.from({ length: MAX_SEGMENTS_PER_USER_TOTAL }, (_, index) => `segment.pad-${index}`);
		await service.host.storage.set(`author.${AUTHOR.id}`, userIndex);
		const legacyValue = [legacySegment("legacy-user-cap")];
		await service.host.storage.set(`media_segments_${FILE}`, legacyValue);
		const warn = spyOn(service.host.logger, "warn");

		const listed = await call(service, "GET", "/segments", { user: VIEWER, query: { mediaFileId: FILE } });

		expect(listed.status).toBe(200);
		expect(await service.host.storage.get(`media_segments_${FILE}`)).toEqual(legacyValue);
		expect(await service.host.storage.get(`author.${AUTHOR.id}`)).toEqual(userIndex);
		expect(await service.host.storage.list("segment.")).toEqual([]);
		expect(warn).toHaveBeenCalled();
	});

	test("migrates valid legacy entries but shrinks the legacy key to the invalid entry when any entry is invalid", async () => {
		const service = await startService();
		const legacyValue = [legacySegment("legacy-valid"), { id: "legacy-invalid" }];
		await service.host.storage.set(`media_segments_${FILE}`, legacyValue);
		const warn = spyOn(service.host.logger, "warn");

		const listed = await call(service, "GET", "/segments", { user: VIEWER, query: { mediaFileId: FILE } });

		expect(listed.status).toBe(200);
		expect((listed.body as SegmentBody[]).map((segment) => segment.id)).toEqual(["legacy-valid"]);
		expect(await service.host.storage.get(`media_segments_${FILE}`)).toEqual([{ id: "legacy-invalid" }]);
		expect(warn).toHaveBeenCalled();
	});

	test("a deleted migrated legacy segment is not resurrected by a retained legacy value", async () => {
		const service = await startService();
		await service.host.storage.set(`media_segments_${FILE}`, [legacySegment("legacy-valid"), { id: "legacy-invalid" }]);

		const listed = await call(service, "GET", "/segments", { user: VIEWER, query: { mediaFileId: FILE } });
		expect((listed.body as SegmentBody[]).map((segment) => segment.id)).toEqual(["legacy-valid"]);

		const deleted = await call(service, "DELETE", "/segments", { user: AUTHOR, query: { id: "legacy-valid", mediaFileId: FILE } });
		expect(deleted.status).toBe(200);

		const afterDelete = await call(service, "GET", "/segments", { user: VIEWER, query: { mediaFileId: FILE } });
		expect((afterDelete.body as SegmentBody[]).map((segment) => segment.id)).toEqual([]);
		expect(await service.host.storage.get(`media_segments_${FILE}`)).toEqual([{ id: "legacy-invalid" }]);
	});

	test("sweeps dangling author-index keys before refusing at the per-user cap", async () => {
		const service = await startService();
		const existingId = await submitId(service);
		const existingKeys = (await service.host.storage.get(`author.${AUTHOR.id}`)) as string[];
		expect(existingKeys).toHaveLength(1);
		const dangling = Array.from({ length: MAX_SEGMENTS_PER_USER_TOTAL - 1 }, (_, index) => `segment.${"0".repeat(15)}.dangling-${index}`);
		await service.host.storage.set(`author.${AUTHOR.id}`, [...existingKeys, ...dangling]);

		const secondId = await submitId(service);

		const authorKeys = (await service.host.storage.get(`author.${AUTHOR.id}`)) as string[];
		expect(authorKeys).toHaveLength(2);
		expect(authorKeys.some((key) => key.includes("dangling"))).toBe(false);
		const listed = await call(service, "GET", "/segments", { user: VIEWER, query: { mediaFileId: FILE } });
		expect((listed.body as SegmentBody[]).map((segment) => segment.id).toSorted()).toEqual([existingId, secondId].toSorted());
	});

	test("compacts dangling file-index keys so creating a segment keeps both old and new entries", async () => {
		const service = await startService();
		const firstId = await submitId(service);
		const firstIndex = (await service.host.storage.get(`segments.${FILE}`)) as string[];
		const firstKey = firstIndex[0];
		expect(firstKey).toBeDefined();
		const dangling = Array.from({ length: MAX_SEGMENTS_PER_FILE - 1 }, (_, index) => `segment.dangling-${index}`);
		await service.host.storage.set(`segments.${FILE}`, [firstKey, ...dangling]);

		const secondId = await submitId(service);

		const listed = await call(service, "GET", "/segments", { user: VIEWER, query: { mediaFileId: FILE } });
		expect((listed.body as SegmentBody[]).map((segment) => segment.id).toSorted()).toEqual([firstId, secondId].toSorted());
		const storedIndex = (await service.host.storage.get(`segments.${FILE}`)) as string[];
		expect(storedIndex).toHaveLength(2);
		expect(storedIndex.some((key) => key.startsWith("segment.dangling-"))).toBe(false);
	});
});
