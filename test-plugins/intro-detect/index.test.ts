import { describe, expect, spyOn, test } from "bun:test";
import type { ReelVaultPlugin } from "@reelvault/sdk/plugin";
import { createPluginTestHost } from "@reelvault/sdk/testing";
import plugin, { ANALYZE_JOB, BACKFILL_JOB, CLEANUP_JOB, CLEANUP_TASK } from "./index";
import { cacheKeyFor, dedupeKeyFor, isStaleFingerprint, revisionFingerprint } from "./src/cache";
import { normalizeEnvelope, quantizeEnvelope } from "./src/detect";
import { envelopeToPcm, episodeEnvelope } from "./src/test-signals";

const CAPABILITIES = ["mediaRead", "ffmpegRun", "markers", "jobs", "eventHandler", "storage", "httpRoute"] as const;
const STORAGE_SAFE_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const underTest: ReelVaultPlugin = plugin;
type Host = ReturnType<typeof createPluginTestHost>;
type HostConfig = Parameters<typeof createPluginTestHost>[0];

/** Structural stand-in: the SDK exports this type from plugin/types.ts but not from the plugin entrypoint. */
interface MediaFileInfo {
	mediaFileId: string;
	filePath: string;
	fileName: string;
	durationSeconds: number;
	metadataId: string;
	mediaType: "movie" | "episode";
	movieId?: string | null | undefined;
	episodeId?: string | null | undefined;
}

async function setup(config: HostConfig = {}): Promise<Host> {
	const host = createPluginTestHost({ declaredCapabilities: CAPABILITIES, ...config });
	await underTest.setup(host);
	return host;
}

function fileInfo(mediaFileId: string, metadataId = "md-1"): MediaFileInfo {
	return {
		mediaFileId,
		filePath: `/lib/${mediaFileId}.mkv`,
		fileName: `${mediaFileId}.mkv`,
		durationSeconds: 60,
		metadataId,
		mediaType: "episode",
		movieId: null,
		episodeId: `episode-${mediaFileId}`,
	};
}

function cachedRecord(mediaFileId: string, revisionKey: string, groupKey = "metadata:md-1") {
	return {
		schema: 1 as const,
		mediaFileId,
		groupKey,
		revisionKey,
		windowSeconds: 0.5,
		durationSeconds: 60,
		envelope: quantizeEnvelope(normalizeEnvelope(episodeEnvelope(120, 12, 2))),
		intro: null,
		credits: null,
		createdAt: "2026-01-01T00:00:00.000Z",
	};
}

describe("intro-detect plugin", () => {
	test("registers jobs, routes, task and event handlers", async () => {
		const host = createPluginTestHost({ declaredCapabilities: CAPABILITIES });
		const on = spyOn(host.events, "on");
		await underTest.setup(host);

		expect(host.registeredJobs.map((job) => job.name)).toEqual([ANALYZE_JOB, BACKFILL_JOB, CLEANUP_JOB]);
		expect(host.registeredRoutes.map((route) => `${route.method} ${route.path}`)).toEqual(["GET /status", "POST /analyze"]);
		expect(host.registeredTasks.map((task) => task.id)).toEqual([CLEANUP_TASK]);
		expect(on.mock.calls.map(([event]) => event)).toEqual(["media.file.ready", "media.file.technical-data-updated"]);
	});

	test("autoRun enqueues deduplicated analyses from both events", async () => {
		const host = await setup({ autoRun: true });
		await host.emit("media.file.ready", { libraryId: "lib-1", mediaFileId: "mf-1", metadataId: "md-1" });
		await host.emit("media.file.technical-data-updated", {
			mediaFileId: "mf-1",
			size: 123,
			sourceMtimeMs: 1,
			audioChanged: true,
		});

		expect(host.enqueuedJobs).toHaveLength(2);
		expect(host.enqueuedJobs[0]).toMatchObject({ name: ANALYZE_JOB, data: { mediaFileId: "mf-1", force: false } });
		expect(host.enqueuedJobs[0]?.options?.dedupeKey).toBe(dedupeKeyFor("mf-1"));

		const disabled = await setup({ autoRun: false });
		await disabled.emit("media.file.ready", { libraryId: "lib-1", mediaFileId: "mf-2", metadataId: "md-1" });
		expect(disabled.enqueuedJobs).toHaveLength(0);
	});

	test("status and analyze routes use typed schemas and enforce access", async () => {
		const host = await setup();
		await expect(host.callRoute("GET", "/status")).rejects.toThrow();

		const status = await host.callRoute("GET", "/status", { user: { id: "admin-1", role: "admin" } });
		expect(status.status).toBe(200);
		expect(status.body).toMatchObject({
			pluginId: "org.reelvault.test.intro-detect",
			version: "1.0.0",
			autoRun: true,
			minConfidence: 0.6,
			cacheKeys: 0,
			introDetections: 0,
			creditsDetections: 0,
		});

		await expect(host.callRoute("POST", "/analyze", { body: {} })).rejects.toThrow();
		const analyze = await host.callRoute("POST", "/analyze", {
			body: { mediaFileId: "mf-9" },
			user: { id: "user-1", role: "user" },
		});
		expect(analyze.status).toBe(200);
		expect(analyze.body).toMatchObject({ mediaFileId: "mf-9", forced: true });
		expect(host.enqueuedJobs[0]?.data).toEqual({ mediaFileId: "mf-9", force: true });
		expect(host.enqueuedJobs[0]?.options?.dedupeKey).toBe(dedupeKeyFor("mf-9"));
	});

	test("analysis guards missing files, missing paths, failed ffmpeg and missing stdout", async () => {
		const host = await setup();
		const missing = await host.runJob(ANALYZE_JOB, { mediaFileId: "absent" });
		expect(missing).toMatchObject({ status: "skipped", reason: "media_file_not_found" });

		host.setMediaFile({ id: "no-path", metadataId: "md-1", fileName: "ep.mkv", available: true });
		const noPath = await host.runJob(ANALYZE_JOB, { mediaFileId: "no-path" });
		expect(noPath).toMatchObject({ status: "skipped", reason: "missing_file_path" });

		host.setMediaFile({ id: "mf-1", metadataId: "md-1", fileName: "ep.mkv", filePath: "/lib/ep.mkv", available: true });
		const run = spyOn(host.ffmpeg, "runAnalyse").mockImplementation(async () => ({ exitCode: 1, stderr: "decode failed" }));
		const failed = await host.runJob(ANALYZE_JOB, { mediaFileId: "mf-1" });
		expect(failed).toMatchObject({ status: "error", reason: "ffmpeg_exit_1" });

		run.mockImplementation(async () => ({ exitCode: 0, stderr: "" }));
		const noStdout = await host.runJob(ANALYZE_JOB, { mediaFileId: "mf-1" });
		expect(noStdout).toMatchObject({ status: "error", reason: "no_pcm_output" });

		run.mockImplementation(() => Promise.reject(new Error("ffmpeg unavailable")));
		const thrown = await host.runJob(ANALYZE_JOB, { mediaFileId: "mf-1" });
		expect(thrown).toMatchObject({ status: "error", reason: "ffmpeg unavailable" });
	});

	test("analysis writes native markers, caches by revision and preserves other markers", async () => {
		const host = await setup({ verbose: true });
		host.setMediaFile({ id: "mf-1", metadataId: "md-1", fileName: "ep1.mkv", filePath: "/lib/ep1.mkv", available: true });
		host.setExistingMarkers("mf-1", [
			{
				id: "user-1",
				mediaFileId: "mf-1",
				type: "chapter",
				startSeconds: 1,
				endSeconds: 2,
				label: "User chapter",
				source: "manual",
				pluginId: null,
				createdAt: "2026-01-01T00:00:00.000Z",
				updatedAt: "2026-01-01T00:00:00.000Z",
			},
		]);
		const revisionKey = revisionFingerprint(null);
		await host.storage.set(cacheKeyFor("mf-2", revisionKey), cachedRecord("mf-2", revisionKey));
		await host.storage.set(cacheKeyFor("mf-3", revisionKey), cachedRecord("mf-3", revisionKey));

		const pcm = envelopeToPcm(episodeEnvelope(120, 12, 1));
		const calls: Array<{ args: string[]; options: unknown }> = [];
		const run = spyOn(host.ffmpeg, "runAnalyse").mockImplementation((...args: unknown[]) => {
			calls.push({ args: args[0] as string[], options: args[1] });
			return Promise.resolve({ exitCode: 0, stderr: "", stdout: pcm });
		});
		const result = await host.runJob(ANALYZE_JOB, { mediaFileId: "mf-1" });

		expect(result).toMatchObject({ status: "analyzed", mediaFileId: "mf-1", markers: 1 });
		expect(calls[0]?.args).toEqual(["-i", "/lib/ep1.mkv", "-vn", "-ac", "1", "-ar", "16000", "-f", "s16le", "-"]);
		expect(calls[0]?.options).toMatchObject({ captureStdout: true, timeoutMs: 600_000 });

		const markers = host.getAllMarkers("mf-1");
		const intro = markers.find((marker) => marker.type === "intro");
		expect(intro?.source).toBe("automatic");
		expect(intro?.label).toBe("Intro");
		expect(intro?.startSeconds).toBe(0);
		expect(intro?.endSeconds ?? 0).toBeGreaterThan(5);
		expect(markers.filter((marker) => marker.source === "manual")).toHaveLength(1);
		expect(markers).toHaveLength(2);

		const stored = await host.storage.get(cacheKeyFor("mf-1", revisionKey));
		expect(stored).toMatchObject({ mediaFileId: "mf-1", groupKey: "metadata:md-1", revisionKey });

		const cached = await host.runJob(ANALYZE_JOB, { mediaFileId: "mf-1" });
		expect(cached).toMatchObject({ status: "cached", mediaFileId: "mf-1" });
		expect(run).toHaveBeenCalledTimes(1);
		expect(host.getAllMarkers("mf-1")).toHaveLength(2);
	});

	test("no cached siblings means no intro marker", async () => {
		const host = await setup();
		host.setMediaFile({ id: "mf-1", metadataId: "md-1", fileName: "ep.mkv", filePath: "/lib/ep.mkv", available: true });
		spyOn(host.ffmpeg, "runAnalyse").mockImplementation(async () => ({
			exitCode: 0,
			stderr: "",
			stdout: envelopeToPcm(episodeEnvelope(120, 12, 1)),
		}));

		const result = await host.runJob(ANALYZE_JOB, { mediaFileId: "mf-1" });
		expect(result).toMatchObject({ status: "analyzed", markers: 0 });
		expect(host.getAllMarkers("mf-1")).toHaveLength(0);
	});

	test("backfill pages through media files, reports progress and respects abort", async () => {
		const host = await setup();
		const files = [0, 1, 2, 3, 4].map((index) => fileInfo(`mf-${index}`));
		spyOn(host.media, "listAllMediaFiles").mockImplementation((...args: unknown[]) => {
			const options = args[0] as { limit?: number; offset?: number } | undefined;
			const limit = options?.limit ?? 100;
			const offset = options?.offset ?? 0;
			return Promise.resolve(files.slice(offset, offset + limit));
		});

		const result = await host.runJob(BACKFILL_JOB, { limit: 2, maxFiles: 10 });
		expect(result).toEqual({ scanned: 5, enqueued: 5, aborted: false });
		expect(host.enqueuedJobs.map((job) => job.data)).toEqual(files.map((file) => ({ mediaFileId: file.mediaFileId, force: false })));
		expect(host.jobProgress.findLast((entry) => entry.name === BACKFILL_JOB)?.percent).toBe(100);

		const job = host.registeredJobs.find((candidate) => candidate.name === BACKFILL_JOB);
		if (job === undefined) throw new Error("backfill job was not registered");
		const controller = new AbortController();
		controller.abort();
		const before = host.enqueuedJobs.length;
		await job.handler({
			taskId: "aborted-backfill",
			name: BACKFILL_JOB,
			data: { limit: 2 },
			attempt: 1,
			signal: controller.signal,
			logger: host.logger,
		});
		expect(host.enqueuedJobs).toHaveLength(before);
	});

	test("cleanup removes fingerprints for missing files and the scheduled task runs", async () => {
		const host = await setup();
		const revisionKey = revisionFingerprint(null);
		await host.storage.set(cacheKeyFor("keep", revisionKey), cachedRecord("keep", revisionKey));
		await host.storage.set(cacheKeyFor("gone", revisionKey), cachedRecord("gone", revisionKey));
		spyOn(host.media, "listAllMediaFiles").mockImplementation(async () => [fileInfo("keep")]);

		const result = await host.runJob(CLEANUP_JOB, {});
		expect(result).toEqual({ inspected: 2, removed: 1, aborted: false });
		expect(await host.storage.get(cacheKeyFor("keep", revisionKey))).toBeDefined();
		expect(await host.storage.get(cacheKeyFor("gone", revisionKey))).toBeUndefined();
		expect(await host.runTask(CLEANUP_TASK)).toContain("cleanup-intros:");
	});

	test("cache helpers produce storage-safe keys and correct staleness decisions", () => {
		const key = cacheKeyFor("mf-1", revisionFingerprint(null));
		expect(key).toMatch(STORAGE_SAFE_KEY);
		expect(key.length).toBeLessThan(128);
		expect(key).toBe(cacheKeyFor("mf-1", "unknown"));
		expect(dedupeKeyFor("mf-1")).toBe("intro-detect.analyze.mf-1");
		expect(revisionFingerprint(null)).toBe("unknown");
		expect(revisionFingerprint({ size: 10, sourceMtimeMs: 1, audioStreams: [] })).toBe(
			revisionFingerprint({ size: 10, sourceMtimeMs: 1, audioStreams: [] }),
		);

		const record = { mediaFileId: "mf-1", revisionKey: "rev-a" };
		expect(isStaleFingerprint(record, new Set(["mf-1"]), "rev-a")).toBe(false);
		expect(isStaleFingerprint(record, new Set(), "rev-a")).toBe(true);
		expect(isStaleFingerprint(record, new Set(["mf-1"]), "rev-b")).toBe(true);
	});
});
