import { describe, expect, spyOn, test } from "bun:test";

import type { ReelVaultPlugin } from "@reelvault/sdk/plugin";
import { createPluginTestHost } from "@reelvault/sdk/testing";

import plugin from "./index";
import { cacheKeyFor, dedupeKeyFor, isStaleFingerprint, revisionFingerprint } from "./src/cache";
import { normalizeEnvelope, quantizeEnvelope } from "./src/detect";
import { envelopeToPcm, episodeEnvelope } from "./src/test-signals";

const CAPABILITIES = ["mediaRead", "ffmpegRun", "markers", "jobs", "eventHandler", "storage", "httpRoute"] as const;
const STORAGE_SAFE_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const underTest: ReelVaultPlugin = plugin;
type Host = ReturnType<typeof createPluginTestHost>;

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

async function setup(config: Record<string, unknown> = {}): Promise<Host> {
	const host = createPluginTestHost({ capabilities: { declared: CAPABILITIES, granted: CAPABILITIES }, config });
	await underTest.setup(host);
	return host;
}

/** The server-assigned name of the job registered with this title. */
function jobName(host: Host, title: string): string {
	const job = host.registeredJobs.find((candidate) => candidate.title === title);
	if (job?.name === undefined) throw new Error(`job "${title}" was not registered`);
	return job.name;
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
	test("registers jobs, routes and event handlers; cleanup carries the daily trigger", async () => {
		const host = createPluginTestHost({ capabilities: { declared: CAPABILITIES, granted: CAPABILITIES } });
		const on = spyOn(host.events, "on");
		await underTest.setup(host);

		expect(host.registeredJobs.map((job) => job.title)).toEqual([
			"Analyze intro/credits",
			"Backfill intro detection",
			"Cleanup intro cache",
		]);
		expect(host.registeredJobs.every((job) => job.name !== undefined && job.name.length > 0)).toBe(true);
		expect(host.registeredTasks).toEqual([]);
		const cleanupJob = host.registeredJobs.find((job) => job.title === "Cleanup intro cache");
		expect(cleanupJob?.triggers).toHaveLength(1);
		expect(cleanupJob?.triggers?.[0]).toMatchObject({ type: "daily", timeOfDay: "03:00" });
		expect(cleanupJob?.triggers?.[0]?.id).toBeTruthy();
		expect(host.registeredRoutes.map((route) => `${route.method} ${route.path}`)).toEqual(["GET /status", "POST /analyze"]);
		expect(on.mock.calls.map(([event]) => event)).toEqual(["media.file.ready", "media.file.technical-data-updated"]);
	});

	test("autoRun enqueues deduplicated analyses from both events", async () => {
		const host = await setup({ autoRun: true });
		const analyzeJobName = jobName(host, "Analyze intro/credits");
		const analyzeData = { mediaFileId: "mf-1", force: false };

		await host.emit("media.file.ready", { libraryId: "lib-1", mediaFileId: "mf-1", metadataId: "md-1" });
		expect(host.enqueuedJobs).toHaveLength(1);
		expect(host.enqueuedJobs[0]).toMatchObject({ name: analyzeJobName, data: analyzeData });
		expect(host.enqueuedJobs[0]?.options?.dedupeKey).toBe(dedupeKeyFor("mf-1"));

		// While the first enqueue is still pending, the second event hits the same dedupe key and adds no row.
		await host.emit("media.file.technical-data-updated", {
			mediaFileId: "mf-1",
			size: 123,
			sourceMtimeMs: 1,
			audioChanged: true,
		});
		expect(host.enqueuedJobs).toHaveLength(1);

		// Once the job settles, the same event enqueues a fresh analysis.
		await host.runJob(analyzeJobName, analyzeData);
		await host.emit("media.file.technical-data-updated", {
			mediaFileId: "mf-1",
			size: 123,
			sourceMtimeMs: 1,
			audioChanged: true,
		});
		expect(host.enqueuedJobs).toHaveLength(2);
		expect(host.enqueuedJobs[1]).toMatchObject({ name: analyzeJobName, data: analyzeData });
		expect(host.enqueuedJobs[1]?.options?.dedupeKey).toBe(dedupeKeyFor("mf-1"));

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
		const analyzeJobName = jobName(host, "Analyze intro/credits");
		const missing = await host.runJob(analyzeJobName, { mediaFileId: "absent" });
		expect(missing).toMatchObject({ status: "skipped", reason: "media_file_not_found" });

		host.setMediaFile({ id: "no-path", metadataId: "md-1", fileName: "ep.mkv", available: true });
		const noPath = await host.runJob(analyzeJobName, { mediaFileId: "no-path" });
		expect(noPath).toMatchObject({ status: "skipped", reason: "missing_file_path" });

		host.setMediaFile({ id: "mf-1", metadataId: "md-1", fileName: "ep.mkv", filePath: "/lib/ep.mkv", available: true });
		const run = spyOn(host.ffmpeg, "runAnalyse").mockImplementation(async () => ({ exitCode: 1, stderr: "decode failed" }));
		const failed = await host.runJob(analyzeJobName, { mediaFileId: "mf-1" });
		expect(failed).toMatchObject({ status: "error", reason: "ffmpeg_exit_1" });

		run.mockImplementation(async () => ({ exitCode: 0, stderr: "" }));
		const noStdout = await host.runJob(analyzeJobName, { mediaFileId: "mf-1" });
		expect(noStdout).toMatchObject({ status: "error", reason: "no_pcm_output" });

		run.mockImplementation(() => Promise.reject(new Error("ffmpeg unavailable")));
		const thrown = await host.runJob(analyzeJobName, { mediaFileId: "mf-1" });
		expect(thrown).toMatchObject({ status: "error", reason: "ffmpeg unavailable" });
	});

	test("analysis writes native markers, caches by revision and preserves other markers", async () => {
		const host = await setup({ verbose: true });
		const analyzeJobName = jobName(host, "Analyze intro/credits");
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
		const result = await host.runJob(analyzeJobName, { mediaFileId: "mf-1" });

		expect(result).toMatchObject({ status: "analyzed", mediaFileId: "mf-1", markers: 1 });
		expect(calls[0]?.args).toEqual(["-i", "/lib/ep1.mkv", "-vn", "-ac", "1", "-ar", "16000", "-f", "s16le", "-"]);
		expect(calls[0]?.options).toMatchObject({ captureStdout: true, timeoutMs: 600_000 });

		const markers = host.getAllMarkers("mf-1");
		const intro = markers.find((marker) => marker.type === "intro");
		expect(intro?.source).toBe("plugin");
		expect(intro?.label).toBe("Intro");
		expect(intro?.startSeconds).toBe(0);
		expect(intro?.endSeconds ?? 0).toBeGreaterThan(5);
		expect(markers.filter((marker) => marker.source === "manual")).toHaveLength(1);
		expect(markers).toHaveLength(2);

		const stored = await host.storage.get(cacheKeyFor("mf-1", revisionKey));
		expect(stored).toMatchObject({ mediaFileId: "mf-1", groupKey: "metadata:md-1", revisionKey });

		const cached = await host.runJob(analyzeJobName, { mediaFileId: "mf-1" });
		expect(cached).toMatchObject({ status: "cached", mediaFileId: "mf-1" });
		expect(run).toHaveBeenCalledTimes(1);
		expect(host.getAllMarkers("mf-1")).toHaveLength(2);
	});

	test("no cached siblings means no intro marker", async () => {
		const host = await setup();
		const analyzeJobName = jobName(host, "Analyze intro/credits");
		host.setMediaFile({ id: "mf-1", metadataId: "md-1", fileName: "ep.mkv", filePath: "/lib/ep.mkv", available: true });
		spyOn(host.ffmpeg, "runAnalyse").mockImplementation(async () => ({
			exitCode: 0,
			stderr: "",
			stdout: envelopeToPcm(episodeEnvelope(120, 12, 1)),
		}));

		const result = await host.runJob(analyzeJobName, { mediaFileId: "mf-1" });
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

		const backfillJobName = jobName(host, "Backfill intro detection");
		const result = await host.runJob(backfillJobName, { limit: 2, maxFiles: 10 });
		expect(result).toEqual({ scanned: 5, enqueued: 5, aborted: false });
		expect(host.enqueuedJobs.map((job) => job.data)).toEqual(files.map((file) => ({ mediaFileId: file.mediaFileId, force: false })));
		expect(host.jobProgress.findLast((entry) => entry.name === backfillJobName)?.percent).toBe(100);

		const job = host.registeredJobs.find((candidate) => candidate.name === backfillJobName);
		if (job === undefined) throw new Error("backfill job was not registered");
		const controller = new AbortController();
		controller.abort();
		const before = host.enqueuedJobs.length;
		await job.handler({
			taskId: "aborted-backfill",
			name: backfillJobName,
			data: { limit: 2 },
			attempt: 1,
			signal: controller.signal,
			logger: host.logger,
			updateProgress: () => Promise.resolve(),
		});
		expect(host.enqueuedJobs).toHaveLength(before);
	});

	test("cleanup removes fingerprints for missing files; scheduled trigger runs the same job", async () => {
		const host = await setup();
		const revisionKey = revisionFingerprint(null);
		await host.storage.set(cacheKeyFor("keep", revisionKey), cachedRecord("keep", revisionKey));
		await host.storage.set(cacheKeyFor("gone", revisionKey), cachedRecord("gone", revisionKey));
		spyOn(host.media, "listAllMediaFiles").mockImplementation(async () => [fileInfo("keep")]);

		const cleanupJobName = jobName(host, "Cleanup intro cache");
		const result = await host.runJob(cleanupJobName, {});
		expect(result).toEqual({ inspected: 2, removed: 1, aborted: false });
		expect(await host.storage.get(cacheKeyFor("keep", revisionKey))).toBeDefined();
		expect(await host.storage.get(cacheKeyFor("gone", revisionKey))).toBeUndefined();
		// A scheduled trigger run enqueues `{}` (the server default) and returns the job result object.
		expect(await host.runJob(cleanupJobName, {})).toEqual({ inspected: 1, removed: 0, aborted: false });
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
