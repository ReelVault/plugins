import { describe, expect, spyOn, test } from "bun:test";

import type { PluginHttpRequest, PluginHttpRoute, ReelVaultPlugin } from "@reelvault/sdk/plugin";
import { createPluginTestHost } from "@reelvault/sdk/testing";

import plugin, { nextProbeState, PROBE_ROOM_ID, PROBE_WEBHOOK_SECRET } from "./index";

type ProbeHost = ReturnType<typeof createPluginTestHost>;

const TEST_USER = { id: "user-1", role: "user", profileId: "profile-1" } as const;

function request(body: unknown): PluginHttpRequest {
	return { params: {}, query: {}, headers: {}, body, isPublic: false, user: TEST_USER };
}

/** Signs the canonical `<unix-seconds>.<raw body>` input locally; the verifier authenticates the timestamp. */
async function signWebhook(timestampSeconds: number, body: string): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(PROBE_WEBHOOK_SECRET),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestampSeconds}.${body}`)));

	return [...signature].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function webhookRequest(body: string, headers: Readonly<Record<string, string>>): PluginHttpRequest {
	return {
		params: {},
		query: {},
		headers,
		body,
		rawBody: new TextEncoder().encode(body),
		isPublic: true,
		user: { id: "", role: "public" },
	};
}

function findRoute(host: ProbeHost, method: string, path: string): PluginHttpRoute {
	const found = host.registeredRoutes.find((route) => route.method === method && route.path === path);
	if (!found) throw new Error(`Missing route ${method} ${path}`);

	return found;
}

async function setupProbe(): Promise<ProbeHost> {
	const host = createPluginTestHost({ config: { verbose: true, label: "probe-label" } });
	const probe: ReelVaultPlugin = plugin;
	await probe.setup(host);

	return host;
}

describe("Plugin Probe", () => {
	test("registers every probe extension and the documented routes", async () => {
		const host = await setupProbe();

		expect(host.registeredProviders.map((provider) => provider.id)).toEqual(["plugin-probe.metadata"]);
		expect(host.registeredSubtitleProviders.map((provider) => provider.id)).toEqual(["plugin-probe.subtitles"]);
		expect(host.registeredMediaAnalyzers.map((analyzer) => analyzer.id)).toEqual(["plugin-probe.analyzer"]);
		expect(host.registeredJobs.map((job) => job.title)).toEqual(["Plugin Probe job", "Plugin Probe scheduled tick"]);
		expect(host.registeredJobs.every((job) => job.name !== undefined && job.name.length > 0)).toBe(true);
		expect(host.registeredTasks).toEqual([]);
		const scheduledJob = host.registeredJobs.find((job) => job.title === "Plugin Probe scheduled tick");
		expect(scheduledJob?.triggers).toHaveLength(1);
		expect(scheduledJob?.triggers?.[0]).toMatchObject({ type: "interval", intervalMinutes: 60 });
		expect(scheduledJob?.triggers?.[0]?.id).toBeTruthy();
		expect(host.registeredOperations).toEqual([
			{ id: "search.query", phase: "before" },
			{ id: "search.query", phase: "around" },
			{ id: "search.query", phase: "after" },
		]);
		expect(host.registeredAccessPolicies.map((policy) => policy.id)).toEqual(["plugin-probe.access"]);
		expect(host.registeredChannels.map((channel) => channel.id)).toEqual(["plugin-probe.channel"]);
		expect(host.registeredRoutes.map((route) => `${route.method} ${route.path}`)).toEqual([
			"GET /status",
			"POST /echo",
			"GET /storage",
			"POST /storage",
			"POST /notify",
			"POST /markers",
			"POST /realtime",
			"POST /room",
			"GET /room",
			"POST /room/leave",
			"POST /webhook",
			"POST /job",
		]);
	});

	test("registered operation hooks observe search.query without altering it", async () => {
		const host = await setupProbe();
		const debug = spyOn(host.logger, "debug");
		const canned = { data: [], page: 1, limit: 10, total: 0, totalPages: 0, hasMore: false };
		let coreCalls = 0;

		const output = await host.runOperation("search.query", { q: "probe" }, () => {
			coreCalls += 1;
			return Promise.resolve(canned);
		});

		expect(coreCalls).toBe(1);
		expect(output).toEqual(canned);
		expect(debug).toHaveBeenCalledWith("Operation before search.query (abstaining)", { q: "probe" });
		expect(debug).toHaveBeenCalledWith("Operation around search.query (calling next)", undefined);
		expect(debug).toHaveBeenCalledWith("Operation after search.query (abstaining)", { resultCount: 0 });
	});

	test("provider fixtures return deterministic offline results", async () => {
		const host = await setupProbe();
		const metadata = host.registeredProviders[0];
		const subtitles = host.registeredSubtitleProviders[0];
		const analyzer = host.registeredMediaAnalyzers[0];

		expect(await metadata?.search("movie", "anything")).toEqual([
			{ externalId: "plugin-probe:movie:anything", title: "Plugin Probe Title", releaseDate: "1970-01-01" },
		]);
		const media = { id: "mf-1", metadataId: "md-1", fileName: "movie.mkv", available: true };
		expect(await analyzer?.analyze({ media, logger: host.logger })).toEqual({ source: "plugin-probe" });
		const download = await subtitles?.download("plugin-probe-srt-en");
		expect(download?.format).toBe("srt");
		const srt = download?.content instanceof Uint8Array ? new TextDecoder().decode(download.content) : await download?.content.text();
		expect(srt).toContain("00:00:00,000 --> 00:00:02,000");
	});

	test("subscribes to all current plugin events and logs an emitted payload without failing", async () => {
		const host = createPluginTestHost({ config: { verbose: true, label: "probe-label" } });
		const on = spyOn(host.events, "on");
		const debug = spyOn(host.logger, "debug");
		const error = spyOn(host.logger, "error");
		const probe: ReelVaultPlugin = plugin;
		await probe.setup(host);

		expect(on.mock.calls.map(([event]) => event)).toEqual([
			"plugin.enabled",
			"plugin.disabled",
			"library.scan.started",
			"library.scan.completed",
			"media.file.discovered",
			"media.file.ready",
			"media.file.unavailable",
			"metadata.search.requested",
			"metadata.saved",
			"metadata.refreshed",
			"artifact.created",
			"notification.created",
			"playback.session.started",
			"playback.session.ended",
			"playback.lifecycle.started",
			"playback.lifecycle.progress",
			"playback.lifecycle.stopped",
			"playback.progress.updated",
			"playback.paused",
			"playback.resumed",
			"playback.completed",
			"media.file.identified",
			"media.file.technical-data-updated",
			"media.markers.updated",
		]);

		await host.emit("media.file.ready", { libraryId: "lib-1", mediaFileId: "mf-1", metadataId: "md-1" });
		expect(debug).toHaveBeenCalledWith(
			"Plugin Probe event",
			expect.objectContaining({ event: "media.file.ready", payload: expect.objectContaining({ mediaFileId: "mf-1" }) }),
		);
		expect(error).not.toHaveBeenCalled();
	});

	test("the storage helper increments from a literal state", () => {
		expect(nextProbeState(undefined, "probe", "2026-01-01T00:00:00.000Z")).toEqual({
			count: 1,
			label: "probe",
			updatedAt: "2026-01-01T00:00:00.000Z",
		});
		expect(nextProbeState({ count: 4, label: "old", updatedAt: "before" }, "new", "2026-01-02T00:00:00.000Z")).toEqual({
			count: 5,
			label: "new",
			updatedAt: "2026-01-02T00:00:00.000Z",
		});
	});

	test("storage routes persist a counter through the validated helper", async () => {
		const host = await setupProbe();
		const write = findRoute(host, "POST", "/storage");
		const read = findRoute(host, "GET", "/storage");

		const written = await write.handler(request({ label: "stored" }));
		expect(written.body).toMatchObject({ count: 1, label: "stored" });
		expect(await read.handler(request(undefined))).toEqual(written);
	});

	test("job and notification routes produce observable host records", async () => {
		const host = await setupProbe();
		const job = findRoute(host, "POST", "/job");
		const notify = findRoute(host, "POST", "/notify");

		await job.handler(request({ message: "hi" }));
		await notify.handler(request({ message: "probe message" }));

		const probeJobName = host.registeredJobs.find((candidate) => candidate.title === "Plugin Probe job")?.name;
		// The host generates a server-owned operationId per enqueue (random, so only its presence/shape is assertable).
		expect(host.enqueuedJobs).toEqual([
			{ name: probeJobName, data: { message: "hi" }, options: { dedupeKey: probeJobName, operationId: expect.any(String) } },
		]);
		expect(host.enqueuedJobs[0]?.options.operationId?.length).toBeGreaterThan(0);
		expect(host.createdNotifications).toEqual([
			{
				userId: "user-1",
				profileId: "profile-1",
				type: "plugin-probe.test",
				title: "Plugin Probe notification",
				message: "probe message",
				data: { source: "plugin-probe" },
			},
		]);
	});

	test("room routes join, report presence, fan out and leave", async () => {
		const host = await setupProbe();
		host.setRoomMemberOnline("user-1", true);
		const join = findRoute(host, "POST", "/room");
		const list = findRoute(host, "GET", "/room");
		const leave = findRoute(host, "POST", "/room/leave");

		const joined = await join.handler(request({ message: "hi" }));
		expect(joined.body).toMatchObject({
			roomId: PROBE_ROOM_ID,
			members: [{ userId: "user-1", profileId: "profile-1", online: true, joinedAt: expect.any(String) }],
		});
		expect(host.realtimeRoomSends).toEqual([
			{
				type: "plugin:test-plugin:room",
				payload: { roomId: PROBE_ROOM_ID, type: "presence.ping", data: { userId: "user-1", message: "hi" } },
				targets: ["user-1"],
			},
		]);

		const listed = await list.handler(request(undefined));
		expect(listed.body).toMatchObject({ rooms: [PROBE_ROOM_ID] });
		expect(await leave.handler(request(undefined))).toMatchObject({ body: { roomId: PROBE_ROOM_ID, members: [] } });

		const status = await findRoute(host, "GET", "/status").handler(request(undefined));
		expect(status.body).toMatchObject({ rooms: [PROBE_ROOM_ID], webhook: true });
	});

	test("webhook route accepts a signed delivery and rejects tampered and replayed ones", async () => {
		const host = await setupProbe();
		const webhook = findRoute(host, "POST", "/webhook");
		const body = '{"event":"probe.ping"}';
		const timestamp = Math.floor(Date.now() / 1000);
		const headers = { "x-webhook-timestamp": String(timestamp), "x-webhook-signature": `sha256=${await signWebhook(timestamp, body)}` };

		expect(await webhook.handler(webhookRequest(body, headers))).toMatchObject({
			status: 200,
			body: { verified: true, timestamp },
		});
		expect(await webhook.handler(webhookRequest(body, headers))).toMatchObject({
			status: 401,
			body: { code: "unauthorized", params: { reason: "replay_detected" } },
		});
		expect(await webhook.handler(webhookRequest(`${body} `, headers))).toMatchObject({
			status: 401,
			body: { code: "unauthorized", params: { reason: "signature_mismatch" } },
		});
	});
});
