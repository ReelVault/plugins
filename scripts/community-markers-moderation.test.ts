import { describe, expect, test } from "bun:test";

import { createPluginTestHost } from "@reelvault/sdk/testing";

import plugin from "../plugins/community-markers/index";
import type { Viewer, VoteRules } from "../plugins/community-markers/src/moderation";
import { errorText, getMessages } from "../plugins/community-markers/ui/src/messages";

const RULES = { approvalThreshold: 1, autoApprove: false, downvotesToHide: 2, rejectionThreshold: -2 } satisfies VoteRules;

const FILE = "file-1";
const AUTHOR: Viewer = { id: "author", role: "user" };
const VIEWER: Viewer = { id: "viewer", role: "user" };
const OTHER: Viewer = { id: "other", role: "user" };
const THIRD: Viewer = { id: "third", role: "user" };
const ADMIN: Viewer = { id: "admin", role: "admin" };

type Host = Parameters<NonNullable<typeof plugin.setup>>[0];
type Route = Parameters<Host["routes"]["register"]>[0];
type RouteRequest = Parameters<Route["handler"]>[0];

interface SegmentBody {
	id: string;
	status: string;
}

interface ErrorBody {
	code: string;
}

async function startService() {
	const host = createPluginTestHost({ config: RULES });
	host.setMediaFile({ id: FILE, metadataId: "meta-1", fileName: "file-1.mkv", available: true });

	// The SDK host stamps its own test-plugin id on markers; observe the lists the
	// plugin hands to core instead of reading them back under a different id.
	const synced: Array<{ mediaFileId: string; markers: unknown[] }> = [];
	const setMarkers = host.markers.set.bind(host.markers);
	Object.assign(host.markers, {
		set: (mediaFileId: string, markers: Parameters<typeof host.markers.set>[1]) => {
			synced.push({ mediaFileId, markers: [...markers] });
			return setMarkers(mediaFileId, markers);
		},
	});

	await plugin.setup(host);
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
		isPublic: false,
		user: request.user,
	};
	const response = await route.handler(routeRequest);
	return { status: response.status ?? 200, body: response.body };
}

async function submit(service: Service, user: Viewer = AUTHOR): Promise<string> {
	const response = await call(service, "POST", "/segments", {
		user,
		body: { mediaFileId: FILE, type: "intro", startSeconds: 0, endSeconds: 30 },
	});
	return (response.body as SegmentBody).id;
}

function vote(service: Service, user: Viewer, id: string, value: 1 | -1 | 0) {
	return call(service, "POST", "/segments/vote", { user, query: { id, mediaFileId: FILE }, body: { value } });
}

async function visibleIds(service: Service, user: Viewer): Promise<string[]> {
	const response = await call(service, "GET", "/segments", { user, query: { mediaFileId: FILE } });
	return (response.body as SegmentBody[]).map((segment) => segment.id);
}

describe("community markers service", () => {
	test("two downvotes hide a segment from the player and from other viewers, but not from its author", async () => {
		const service = await startService();
		const id = await submit(service);
		await vote(service, VIEWER, id, 1);
		expect(service.synced.at(-1)?.markers).toHaveLength(1);

		await vote(service, VIEWER, id, -1);
		expect(service.synced.at(-1)?.markers).toHaveLength(1);

		const second = await vote(service, OTHER, id, -1);
		expect((second.body as SegmentBody).status).toBe("hidden");
		expect(service.synced.at(-1)?.markers).toEqual([]);

		expect(await visibleIds(service, VIEWER)).toEqual([]);
		expect(await visibleIds(service, AUTHOR)).toEqual([id]);
		expect(await visibleIds(service, ADMIN)).toEqual([id]);
	});

	test("votes do not bring a hidden segment back", async () => {
		const service = await startService();
		const id = await submit(service);
		await vote(service, VIEWER, id, -1);
		await vote(service, OTHER, id, -1);

		const upvote = await vote(service, THIRD, id, 1);
		expect((upvote.body as SegmentBody).status).toBe("hidden");
		expect(await visibleIds(service, VIEWER)).toEqual([]);
	});

	test("an administrator decision is final: votes no longer hide the segment, and its author cannot delete it", async () => {
		const service = await startService();
		const id = await submit(service);

		const decided = await call(service, "PATCH", "/admin/segments", {
			user: ADMIN,
			query: { id, mediaFileId: FILE },
			body: { status: "approved" },
		});
		expect(decided.status).toBe(200);

		await vote(service, VIEWER, id, -1);
		await vote(service, OTHER, id, -1);
		expect(service.synced.at(-1)?.markers).toHaveLength(1);

		const refused = await call(service, "DELETE", "/segments", { user: AUTHOR, query: { id, mediaFileId: FILE } });
		expect(refused.status).toBe(409);
		expect((refused.body as ErrorBody).code).toBe("segment.locked");

		const removed = await call(service, "DELETE", "/admin/segments", { user: ADMIN, query: { id, mediaFileId: FILE } });
		expect(removed.status).toBe(200);
	});

	test("only the author or an administrator can delete a segment", async () => {
		const service = await startService();
		const id = await submit(service);

		const refused = await call(service, "DELETE", "/segments", { user: VIEWER, query: { id, mediaFileId: FILE } });
		expect(refused.status).toBe(403);
		expect((refused.body as ErrorBody).code).toBe("segment.forbidden");
	});

	test("failed requests answer with an error status and a code", async () => {
		const service = await startService();

		const missing = await call(service, "POST", "/segments/vote", { user: VIEWER, query: { mediaFileId: FILE }, body: { value: 1 } });
		expect(missing.status).toBe(400);
		expect((missing.body as ErrorBody).code).toBe("segment.vote_params_required");

		const unknown = await vote(service, VIEWER, "missing", 1);
		expect(unknown.status).toBe(404);
		expect((unknown.body as ErrorBody).code).toBe("segment.not_found");
	});

	test("parallel submissions for different files both enter the admin index", async () => {
		const service = await startService();
		const otherFile = "file-2";
		service.host.setMediaFile({ id: otherFile, metadataId: "meta-2", fileName: "file-2.mkv", available: true });

		await Promise.all([
			submit(service),
			call(service, "POST", "/segments", {
				user: AUTHOR,
				body: { mediaFileId: otherFile, type: "intro", startSeconds: 0, endSeconds: 30 },
			}),
		]);

		const listed = await call(service, "GET", "/admin/segments", { user: ADMIN });
		const segments = listed.body as { segments: Array<{ mediaFileId: string }> };
		const files = segments.segments.map((segment) => segment.mediaFileId).toSorted();
		expect(files).toEqual([FILE, otherFile].toSorted());
	});
});

describe("translations", () => {
	test("the Polish and English catalogues cover the same keys", () => {
		const en = getMessages("en");
		const pl = getMessages("pl-PL");

		expect(Object.keys(pl.errors).toSorted()).toEqual(Object.keys(en.errors).toSorted());
		expect(Object.keys(pl.statuses).toSorted()).toEqual(Object.keys(en.statuses).toSorted());
		expect(Object.keys(pl.types).toSorted()).toEqual(Object.keys(en.types).toSorted());
	});

	test("a failed request shows the translated text of its code, or the fallback", () => {
		const coded = Object.assign(new Error("HTTP 404: segment.not_found"), { code: "segment.not_found" });
		expect(errorText(getMessages("pl"), coded, "fallback")).toBe("Nie znaleziono segmentu.");
		expect(errorText(getMessages("en"), new Error("network down"), "fallback")).toBe("fallback");
		expect(errorText(getMessages("en"), Object.assign(new Error("x"), { code: "constructor" }), "fallback")).toBe("fallback");
	});
});
