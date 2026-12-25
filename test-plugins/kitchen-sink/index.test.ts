import { describe, expect, spyOn, test } from "bun:test";
import { fileURLToPath } from "node:url";

import type { MetadataCandidate } from "@reelvault/sdk/common";
import type {
	ArtifactCreationCandidate,
	MediaRecognitionCandidate,
	PluginCapabilityName,
	PluginOperationInput,
	PluginOperationOutput,
	ReelVaultPlugin,
} from "@reelvault/sdk/plugin";
import { PLUGIN_EVENT_NAMES } from "@reelvault/sdk/plugin";
import { createPluginTestHost, type PluginTestHost, readRouteStream } from "@reelvault/sdk/testing";

import plugin, { DECLARED_CAPABILITIES } from "./index";

const configuredPlugin: ReelVaultPlugin = plugin;

const TEST_USER = { id: "user-1", role: "user", profileId: "profile-1" } as const;
const ADMIN_USER = { id: "admin-1", role: "admin", profileId: "profile-admin" } as const;
const RAW_BODY = '{"hello":"world"}';
const RAW_SHA256 = "93a23971a914e5eacbf0a8d25154cda309c3c1c72fbb9914d47c60f3cb681588";

/** Signs the canonical `<unix-seconds>.<raw body>` input locally; the verifier authenticates the timestamp. */
async function signRawWebhook(timestampSeconds: number): Promise<string> {
	const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("test-secret"), { name: "HMAC", hash: "SHA-256" }, false, [
		"sign",
	]);
	const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestampSeconds}.${RAW_BODY}`)));

	return `sha256=${[...signature].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}
const MEDIA_FILE = { id: "mf-1", metadataId: "md-1", fileName: "movie.mkv", filePath: "/library/movie.mkv", available: true } as const;

interface SetupOptions {
	readonly capabilities?: readonly PluginCapabilityName[];
	readonly config?: Readonly<Record<string, unknown>>;
}

async function setupKitchenSink(options: SetupOptions = {}): Promise<PluginTestHost> {
	const capabilities = options.capabilities ?? DECLARED_CAPABILITIES;
	const testHost = createPluginTestHost({
		capabilities: { declared: capabilities, granted: capabilities },
		config: {
			verbose: true,
			label: "kitchen-sink-label",
			webhookSecret: "",
			enqueueOnReady: false,
			...options.config,
		},
	});
	await configuredPlugin.setup(testHost);

	return testHost;
}

interface ManifestProbe {
	readonly apiVersion: number;
	readonly minServerVersion: string;
	readonly capabilities: readonly string[];
	readonly permissions: ReadonlyArray<{ readonly name: string; readonly reason: string }>;
}

describe("Kitchen Sink", () => {
	test("manifest v2 grants every capability with a reason", async () => {
		const manifest = (await Bun.file(fileURLToPath(new URL("./plugin.json", import.meta.url))).json()) as ManifestProbe;

		expect(manifest.apiVersion).toBe(2);
		expect(manifest.minServerVersion).toBe("1.4.0");
		expect([...manifest.capabilities]).toEqual([...DECLARED_CAPABILITIES]);
		expect(manifest.permissions.map((permission) => permission.name)).toEqual([...DECLARED_CAPABILITIES]);
		expect(manifest.permissions.every((permission) => permission.reason.length > 0)).toBe(true);
	});

	test("registers the documented routes, fixtures, jobs and operations", async () => {
		const testHost = await setupKitchenSink();

		expect(testHost.registeredRoutes.map((registered) => `${registered.method} ${registered.path}`)).toEqual([
			"GET /status",
			"GET /admin",
			"POST /echo",
			"POST /raw",
			"GET /sse",
			"GET /storage",
			"POST /storage",
			"POST /blob",
			"GET /blob",
			"POST /markers",
			"POST /notify",
			"GET /artifacts",
			"POST /artifact",
			"POST /job",
			"GET /room",
			"POST /room/join",
			"POST /room/send",
			"POST /access",
			"POST /playback",
			"GET /metadata",
			"GET /revision",
			"GET /frame",
			"GET /analyzer",
			"GET /search",
			"GET /pre-roll",
		]);
		expect(testHost.registeredProviders.map((provider) => provider.id)).toEqual(["kitchensink.metadata"]);
		expect(testHost.registeredSubtitleProviders.map((provider) => provider.id)).toEqual(["kitchensink.subtitles"]);
		expect(testHost.registeredMediaAnalyzers.map((analyzer) => analyzer.id)).toEqual(["kitchensink.analyzer"]);
		expect(testHost.registeredChannels.map((channel) => channel.id)).toEqual(["kitchensink.channel"]);
		expect(testHost.registeredAccessPolicies.map((policy) => policy.id)).toEqual(["kitchensink.access"]);
		expect(testHost.registeredAuthProviders.map((provider) => provider.id)).toEqual(["kitchensink.auth"]);
		expect(testHost.registeredJobs.map((job) => job.title)).toEqual(["Kitchen Sink probe job", "Kitchen Sink scheduled tick"]);
		expect(testHost.registeredJobs.every((job) => job.name !== undefined && job.name.length > 0)).toBe(true);
		expect(testHost.registeredTasks).toEqual([]);
		const scheduledJob = testHost.registeredJobs.find((job) => job.title === "Kitchen Sink scheduled tick");
		expect(scheduledJob?.triggers).toHaveLength(1);
		expect(scheduledJob?.triggers?.[0]).toMatchObject({ type: "interval", intervalMinutes: 60 });
		expect(scheduledJob?.triggers?.[0]?.id).toBeTruthy();
		expect(testHost.registeredOperations).toEqual([
			{ id: "search.query", phase: "before" },
			{ id: "search.query", phase: "after" },
		]);
	});

	test("status summarizes the fixture and resolves the provided plugin service", async () => {
		const testHost = await setupKitchenSink();

		const status = await testHost.callRoute("GET", "/status", { user: TEST_USER });
		expect(status.status).toBe(200);
		expect(status.body).toMatchObject({
			label: "kitchen-sink-label",
			verbose: true,
			events: PLUGIN_EVENT_NAMES.length,
			service: "org.reelvault.test.kitchen-sink.probe",
			webhookVerification: "skipped",
			playback: true,
			operations: ["search.query:before", "search.query:after"],
			probeService: { ping: "pong" },
		});
		expect(testHost.services.list()).toEqual([{ id: "org.reelvault.test.kitchen-sink.probe", version: "1.0.0", pluginId: "test-plugin" }]);

		await expect(testHost.callRoute("GET", "/admin", { user: TEST_USER })).rejects.toMatchObject({
			code: "plugin.route_forbidden",
			params: { access: "admin" },
		});
		const admin = await testHost.callRoute("GET", "/admin", { user: ADMIN_USER });
		expect(admin.body).toEqual({ role: "admin", label: "kitchen-sink-label" });
	});

	test("echo validates its JSON body and returns it unchanged", async () => {
		const testHost = await setupKitchenSink();

		const echoed = await testHost.callRoute("POST", "/echo", { user: TEST_USER, body: { message: "hi", tags: ["a", "b"] } });
		expect(echoed.body).toEqual({ message: "hi", tags: ["a", "b"] });
		await expect(testHost.callRoute("POST", "/echo", { user: TEST_USER, body: { tags: [] } })).rejects.toMatchObject({
			code: "plugin.route_request_invalid",
			params: { part: "body" },
		});
	});

	test("raw route echoes the exact public body and hashes it", async () => {
		const testHost = await setupKitchenSink();
		const bytes = new TextEncoder().encode(RAW_BODY);

		const response = await testHost.callRoute("POST", "/raw", { rawBody: bytes });
		expect(response.status).toBe(200);
		expect(response.body).toEqual({ received: RAW_BODY, length: 17, sha256: RAW_SHA256, verification: "skipped" });
	});

	test("raw route accepts a signed webhook and rejects a bad signature", async () => {
		const testHost = await setupKitchenSink({ config: { webhookSecret: "test-secret" } });
		const bytes = new TextEncoder().encode(RAW_BODY);
		const timestamp = Math.floor(Date.now() / 1000);
		const headers = {
			"x-webhook-timestamp": String(timestamp),
			"x-webhook-signature": await signRawWebhook(timestamp),
		};

		const accepted = await testHost.callRoute("POST", "/raw", { rawBody: bytes, headers });
		expect(accepted.body).toMatchObject({ received: RAW_BODY, sha256: RAW_SHA256, verification: "ok" });

		const rejected = await testHost.callRoute("POST", "/raw", {
			rawBody: bytes,
			headers: { ...headers, "x-webhook-signature": `sha256=${"00".repeat(32)}` },
		});
		expect(rejected.status).toBe(401);
		expect(rejected.body).toMatchObject({ code: "kitchensink.signature_invalid", params: { code: "signature_mismatch" } });
	});

	test("sse route emits three JSON data frames and closes", async () => {
		const testHost = await setupKitchenSink();

		const response = await testHost.callRoute("GET", "/sse", { user: TEST_USER });
		expect(response.status).toBe(200);
		expect(response.headers["content-type"]).toBe("text/event-stream");
		expect(await readRouteStream(response)).toBe(
			'data: {"index":1,"event":"kitchensink.tick"}\n\ndata: {"index":2,"event":"kitchensink.tick"}\n\ndata: {"index":3,"event":"kitchensink.tick"}\n\n',
		);
	});

	test("storage routes round-trip an atomic counter", async () => {
		const testHost = await setupKitchenSink();

		const initial = await testHost.callRoute("GET", "/storage", { user: TEST_USER });
		expect(initial.body).toEqual({ count: 0, label: "", updatedAt: "" });

		const written = await testHost.callRoute("POST", "/storage", {
			user: TEST_USER,
			body: { label: "stored", updatedAt: "2026-01-01T00:00:00.000Z" },
		});
		expect(written.body).toEqual({ count: 1, label: "stored", updatedAt: "2026-01-01T00:00:00.000Z" });

		const readBack = await testHost.callRoute("GET", "/storage", { user: TEST_USER });
		expect(readBack.body).toEqual({ count: 1, label: "stored", updatedAt: "2026-01-01T00:00:00.000Z" });
	});

	test("blob routes round-trip small text content", async () => {
		const testHost = await setupKitchenSink();

		const written = await testHost.callRoute("POST", "/blob", { user: TEST_USER, body: { text: "hello blob" } });
		expect(written.body).toEqual({ key: "kitchensink.blob", contentType: "text/plain", size: 10 });

		const readBack = await testHost.callRoute("GET", "/blob", { user: TEST_USER });
		expect(readBack.body).toEqual({ text: "hello blob", contentType: "text/plain", size: 10 });
	});

	test("marker route writes one safe chapter and rejects an inverted range", async () => {
		const testHost = await setupKitchenSink();
		testHost.setMediaFile(MEDIA_FILE);

		const written = await testHost.callRoute("POST", "/markers", { user: TEST_USER, body: { mediaFileId: "mf-1" } });
		expect(written.body).toMatchObject({
			mediaFileId: "mf-1",
			markers: [{ type: "chapter", startSeconds: 5, endSeconds: 10, label: "Kitchen Sink", source: "plugin" }],
		});

		const rejected = await testHost.callRoute("POST", "/markers", {
			user: TEST_USER,
			body: { mediaFileId: "mf-1", startSeconds: 10, endSeconds: 5 },
		});
		expect(rejected.status).toBe(400);
		expect(rejected.body).toMatchObject({ code: "kitchensink.invalid_marker" });
	});

	test("notify route creates a caller-scoped notification", async () => {
		const testHost = await setupKitchenSink();

		const response = await testHost.callRoute("POST", "/notify", { body: { message: "ping" }, user: TEST_USER });
		expect(response.body).toEqual({ created: true, userId: "user-1" });
		expect(testHost.createdNotifications).toEqual([
			{
				userId: "user-1",
				profileId: "profile-1",
				type: "kitchensink.probe",
				title: "Kitchen Sink notification",
				message: "ping",
				data: { source: "kitchen-sink" },
			},
		]);
	});

	test("notification channel logs each delivered notification", async () => {
		const testHost = await setupKitchenSink();
		const info = spyOn(testHost.logger, "info");

		await testHost.deliverToChannels({ id: "n-1", userId: "user-1", type: "kitchensink.probe", title: "Hi" });
		expect(info).toHaveBeenCalledWith("Notification channel delivery", {
			id: "n-1",
			userId: "user-1",
			type: "kitchensink.probe",
			title: "Hi",
		});
	});

	test("artifact routes write and list a small JSON artifact", async () => {
		const testHost = await setupKitchenSink();
		testHost.setMediaFile(MEDIA_FILE);

		const written = await testHost.callRoute("POST", "/artifact", { user: TEST_USER, body: { mediaFileId: "mf-1" } });
		expect(written.body).toMatchObject({
			artifact: { mediaFileId: "mf-1", pluginId: "test-plugin", kind: "preview", contentType: "application/json" },
		});

		const listed = await testHost.callRoute("GET", "/artifacts", { user: TEST_USER, query: { mediaFileId: "mf-1" } });
		expect(listed.body).toMatchObject({
			artifacts: [{ mediaFileId: "mf-1", kind: "preview", contentType: "application/json" }],
		});
	});

	test("job route enqueues a job and both job handlers return their fixtures", async () => {
		const testHost = await setupKitchenSink();
		const probeJobName = testHost.registeredJobs.find((job) => job.title === "Kitchen Sink probe job")?.name;
		const scheduledJobName = testHost.registeredJobs.find((job) => job.title === "Kitchen Sink scheduled tick")?.name;
		if (probeJobName === undefined || scheduledJobName === undefined) throw new Error("probe jobs were not registered");

		const queued = await testHost.callRoute("POST", "/job", { user: TEST_USER, body: { message: "hi" } });
		expect(queued.body).toMatchObject({ name: probeJobName });
		// The host generates a server-owned operationId per enqueue (random, so only its presence/shape is assertable).
		expect(testHost.enqueuedJobs).toEqual([
			{ name: probeJobName, data: { message: "hi" }, options: { dedupeKey: probeJobName, operationId: expect.any(String) } },
		]);
		expect(testHost.enqueuedJobs[0]?.options?.operationId?.length).toBeGreaterThan(0);
		expect(await testHost.runJob(probeJobName, { message: "job" })).toEqual({ handled: true, message: "job" });
		expect(await testHost.runJob(scheduledJobName, undefined)).toBe("kitchensink.task tick");
	});

	test("room routes join the caller and send one message to room members", async () => {
		const testHost = await setupKitchenSink();

		const opened = await testHost.callRoute("GET", "/room", { user: TEST_USER, query: { roomId: "kitchensink.room" } });
		expect(opened.body).toEqual({ roomId: "kitchensink.room", members: [] });

		const joined = await testHost.callRoute("POST", "/room/join", {
			user: TEST_USER,
			body: { roomId: "kitchensink.room", userId: "user-1", profileId: "profile-1" },
		});
		expect(joined.body).toEqual({
			roomId: "kitchensink.room",
			members: [{ userId: "user-1", profileId: "profile-1", online: false }],
		});

		const sent = await testHost.callRoute("POST", "/room/send", {
			user: TEST_USER,
			body: { roomId: "kitchensink.room", message: "hello" },
		});
		expect(sent.body).toEqual({ roomId: "kitchensink.room", sent: true, type: "kitchensink.room.ping" });
		expect(testHost.realtimeRoomSends).toEqual([
			{
				type: "plugin:test-plugin:room",
				payload: { roomId: "kitchensink.room", type: "kitchensink.room.ping", data: { message: "hello" } },
				targets: ["user-1"],
			},
		]);
	});

	test("room members reflect seeded presence", async () => {
		const testHost = await setupKitchenSink();
		await testHost.callRoute("POST", "/room/join", { user: TEST_USER, body: { roomId: "kitchensink.room", userId: "user-1" } });
		testHost.setRoomMemberOnline("user-1", true);

		const members = await testHost.callRoute("GET", "/room", { user: TEST_USER, query: { roomId: "kitchensink.room" } });
		expect(members.body).toEqual({
			roomId: "kitchensink.room",
			members: [{ userId: "user-1", profileId: null, online: true }],
		});
	});

	test("access route and registered policy both abstain", async () => {
		const testHost = await setupKitchenSink();

		const response = await testHost.callRoute("POST", "/access", { user: TEST_USER, body: { userId: "user-1", mediaFileId: "mf-1" } });
		expect(response.body).toEqual({ allowed: true, denial: null });
		expect(
			await testHost.checkAccess({ userId: "user-1", profileId: "profile-1", resource: "stream", action: "play", mediaFileId: "mf-1" }),
		).toBeUndefined();
	});

	test("playback route authorizes the caller session", async () => {
		const testHost = await setupKitchenSink();
		const info = spyOn(testHost.logger, "info");

		const response = await testHost.callRoute("POST", "/playback", {
			body: { mediaFileId: "mf-1", sessionId: "session-1" },
			user: TEST_USER,
		});
		expect(response.body).toEqual({ allowed: true });
		expect(info).toHaveBeenCalledWith("Playback authorization allowed", { sessionId: "session-1", mediaFileId: "mf-1" });
	});

	test("metadata and revision routes read seeded library data", async () => {
		const testHost = await setupKitchenSink();
		testHost.setMetadataItem({
			id: "md-1",
			type: "movie",
			title: "Seeded Title",
			releaseDate: "1970-01-01",
			contentRating: null,
			externalIds: [],
		});
		testHost.setMediaRevision("mf-1", {
			size: 1234,
			sourceMtimeMs: 1700000000000,
			audioStreams: [{ index: 0, channels: 2, isDefault: true }],
		});

		const metadata = await testHost.callRoute("GET", "/metadata", { user: TEST_USER, query: { metadataId: "md-1" } });
		expect(metadata.body).toEqual({ metadataId: "md-1", title: "Seeded Title", type: "movie" });

		const revision = await testHost.callRoute("GET", "/revision", { user: TEST_USER, query: { mediaFileId: "mf-1" } });
		expect(revision.body).toEqual({
			size: 1234,
			sourceMtimeMs: 1700000000000,
			audioStreams: [{ index: 0, channels: 2, isDefault: true }],
		});

		const missing = await testHost.callRoute("GET", "/metadata", { user: TEST_USER, query: { metadataId: "md-missing" } });
		expect(missing.status).toBe(404);
		expect(missing.body).toMatchObject({ code: "kitchensink.metadata_missing" });
	});

	test("frame route extracts webp and jpeg frames through the host ffmpeg API", async () => {
		const testHost = await setupKitchenSink();

		const webp = await testHost.callRoute("GET", "/frame", { user: TEST_USER, query: { mediaFileId: "mf-1" } });
		expect(webp.body).toEqual({ contentType: "image/webp", bytes: 1 });

		const jpeg = await testHost.callRoute("GET", "/frame", { user: TEST_USER, query: { mediaFileId: "mf-1", format: "jpeg" } });
		expect(jpeg.body).toEqual({ contentType: "image/jpeg", bytes: 1 });
	});

	test("fixture providers return deterministic offline results", async () => {
		const testHost = await setupKitchenSink();
		const metadata = testHost.registeredProviders[0];
		const subtitles = testHost.registeredSubtitleProviders[0];
		const auth = testHost.registeredAuthProviders[0];
		if (!(metadata && subtitles && auth)) throw new Error("Fixture providers were not registered");

		expect(await metadata.search("movie", "matrix")).toEqual([
			{ externalId: "kitchensink:movie:matrix", title: "Kitchen Sink Title", releaseDate: "1971-01-01" },
		]);
		if (!auth.authenticate) throw new Error("Kitchen Sink auth provider has no authenticate method");
		expect(await auth.authenticate({ username: "anyone", password: "anything" })).toBeNull();

		const download = await subtitles.download("kitchensink-srt-en");
		expect(download?.format).toBe("srt");
		const srt = download?.content instanceof Uint8Array ? new TextDecoder().decode(download.content) : await download?.content.text();
		expect(srt).toBe("1\n00:00:00,000 --> 00:00:01,000\nKitchen Sink\n\n");

		const analyzer = await testHost.callRoute("GET", "/analyzer", { user: TEST_USER });
		expect(analyzer.body).toEqual({
			id: "kitchensink.analyzer",
			name: "Kitchen Sink Analyzer",
			version: "1.0.0",
			analysis: { source: "kitchen-sink" },
		});
	});

	test("search and pre-roll endpoints return safe fixture payloads", async () => {
		const testHost = await setupKitchenSink();

		const search = await testHost.callRoute("GET", "/search", { user: TEST_USER, query: { query: "matrix" } });
		expect(search.body).toEqual({
			items: [
				{
					providerId: "kitchensink.search",
					externalId: "kitchensink:fixture",
					mediaType: "movie",
					title: "Kitchen Sink Fixture",
					year: 1971,
					state: "available",
				},
			],
		});

		const preRoll = await testHost.callRoute("GET", "/pre-roll", { user: TEST_USER, query: { mediaFileId: "mf-1" } });
		expect(preRoll.body).toEqual({ entries: [] });
	});

	test("subscribes to every plugin event and logs an emitted payload", async () => {
		const testHost = createPluginTestHost({
			capabilities: { declared: DECLARED_CAPABILITIES, granted: DECLARED_CAPABILITIES },
			config: {
				verbose: true,
				label: "kitchen-sink-label",
				webhookSecret: "",
				enqueueOnReady: false,
			},
		});
		const on = spyOn(testHost.events, "on");
		const debug = spyOn(testHost.logger, "debug");
		const error = spyOn(testHost.logger, "error");
		await configuredPlugin.setup(testHost);

		// Every SDK event once, then the dedicated media.file.ready handler.
		expect(on.mock.calls.map(([event]) => event)).toEqual([...PLUGIN_EVENT_NAMES, "media.file.ready"]);

		await testHost.emit("media.file.ready", { libraryId: "lib-1", mediaFileId: "mf-1", metadataId: "md-1" });
		expect(debug).toHaveBeenCalledWith(
			"Kitchen Sink event",
			expect.objectContaining({ event: "media.file.ready", payload: expect.objectContaining({ mediaFileId: "mf-1" }) }),
		);
		expect(testHost.enqueuedJobs).toEqual([]);
		expect(error).not.toHaveBeenCalled();
	});

	test("media.file.ready enqueues a probe job when configured", async () => {
		const testHost = await setupKitchenSink({ config: { enqueueOnReady: true } });

		await testHost.emit("media.file.ready", { libraryId: "lib-1", mediaFileId: "mf-1", metadataId: "md-1" });
		const probeJobName = testHost.registeredJobs.find((job) => job.title === "Kitchen Sink probe job")?.name;
		if (!probeJobName) throw new Error("Kitchen Sink probe job was not registered");
		expect(testHost.enqueuedJobs).toEqual([
			{
				name: probeJobName,
				data: { message: "ready:mf-1" },
				options: { dedupeKey: `${probeJobName}:ready`, operationId: expect.any(String) },
			},
		]);
		expect(testHost.enqueuedJobs[0]?.options?.operationId?.length).toBeGreaterThan(0);
	});

	test("core hooks abstain without changing their candidates", async () => {
		const testHost = await setupKitchenSink();
		const metadataCandidate = {
			type: "movie",
			identity: { providerId: "kitchensink", entityType: "movie", externalId: "x-1" },
			title: "Candidate",
			artwork: [{ kind: "poster", url: "https://example.test/poster.jpg" }],
		} satisfies MetadataCandidate;
		const recognitionCandidate = { type: "movie", title: "Movie.mkv" } satisfies MediaRecognitionCandidate;
		const artifactCandidate = {
			mediaFileId: "mf-1",
			kind: "preview",
			contentType: "application/json",
			size: 15,
		} satisfies ArtifactCreationCandidate;

		expect(await testHost.runBeforeMetadataSave(metadataCandidate)).toEqual(metadataCandidate);
		expect(await testHost.runBeforeMediaRecognition(recognitionCandidate)).toEqual(recognitionCandidate);
		expect(await testHost.runBeforeArtifactCreate(artifactCandidate)).toEqual(artifactCandidate);
	});

	test("search.query operations log and return the input and output unchanged", async () => {
		const testHost = createPluginTestHost({
			capabilities: { declared: DECLARED_CAPABILITIES, granted: DECLARED_CAPABILITIES },
			config: {
				verbose: true,
				label: "kitchen-sink-label",
				webhookSecret: "",
				enqueueOnReady: false,
			},
		});
		const before = spyOn(testHost.operations, "before");
		const after = spyOn(testHost.operations, "after");
		await configuredPlugin.setup(testHost);

		const beforeCall = before.mock.calls.find(([id]) => id === "search.query");
		const afterCall = after.mock.calls.find(([id]) => id === "search.query");
		if (!(beforeCall && afterCall)) throw new Error("search.query operations were not registered");

		const input: PluginOperationInput<"search.query"> = { q: "matrix", page: 1 };
		const output: PluginOperationOutput<"search.query"> = { data: [], page: 1, limit: 10, total: 0, totalPages: 0, hasMore: false };
		expect(await beforeCall[1](input)).toBe(input);
		expect(await afterCall[1](input, output)).toBe(output);
	});

	test("setup fails fast when the public route capability is not declared", async () => {
		const testHost = createPluginTestHost({
			capabilities: {
				declared: DECLARED_CAPABILITIES.filter((capability) => capability !== "httpPublicRoute"),
				granted: DECLARED_CAPABILITIES.filter((capability) => capability !== "httpPublicRoute"),
			},
			config: {
				verbose: true,
				label: "kitchen-sink-label",
				webhookSecret: "",
				enqueueOnReady: false,
			},
		});

		await expect(configuredPlugin.setup(testHost)).rejects.toMatchObject({
			code: "plugin.capability_undeclared",
			params: { capability: "httpPublicRoute" },
		});
	});

	test("a capability-gated route is refused when its capability is not declared", async () => {
		const testHost = await setupKitchenSink({
			capabilities: DECLARED_CAPABILITIES.filter((capability) => capability !== "storage"),
		});

		await expect(testHost.callRoute("GET", "/storage", { user: TEST_USER })).rejects.toMatchObject({
			code: "plugin.capability_undeclared",
			params: { capability: "storage" },
		});
	});

	test("lifecycle callbacks log their transitions", async () => {
		const testHost = await setupKitchenSink();
		const info = spyOn(testHost.logger, "info");

		await plugin.onEnable?.();
		await plugin.onDisable?.();
		await plugin.onUnload?.();
		expect(info.mock.calls.map(([message]) => message)).toEqual(["onEnable", "onDisable", "onUnload"]);
	});
});
