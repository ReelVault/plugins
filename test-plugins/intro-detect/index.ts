import {
	definePlugin,
	ok,
	type PluginHost,
	type PluginHttpRoute,
	type PluginJobContext,
	type PluginMediaRevision,
	readStored,
	route,
	type Static,
	t,
	updateStored,
} from "@reelvault/sdk/plugin";
import { config, DEFAULTS, type IntroDetectConfig } from "./config";
import { CACHE_PREFIX, cacheKeyFor, dedupeKeyFor, isStaleFingerprint, revisionFingerprint, STATUS_KEY } from "./src/cache";
import {
	type DetectionResult,
	dequantizeEnvelope,
	detectSegments,
	normalizeEnvelope,
	pcmToEnergyWindows,
	quantizeEnvelope,
	type SegmentDetection,
	type SiblingEnvelope,
} from "./src/detect";

export const ANALYZE_JOB = "analyze-intro";
export const BACKFILL_JOB = "backfill-intros";
export const CLEANUP_JOB = "cleanup-intros";
export const CLEANUP_TASK = "cleanup-intros";

const PLUGIN_ID = "org.reelvault.test.intro-detect";
const PLUGIN_VERSION = "1.0.0";
const SAMPLE_RATE_HZ = 16000;
const FFMPEG_TIMEOUT_MS = 10 * 60_000;
const MAX_STDOUT_BYTES = 64 * 1024 * 1024;
const MAX_ENVELOPE_SAMPLES = 2048;
const SAFE_FINGERPRINT_BYTES = 48 * 1024;
const MAX_CACHE_KEYS = 500;
const MAX_SIBLINGS = 24;
const PAGE_SIZE = 100;
const MAX_BACKFILL_FILES = 2000;
const MAX_CLEANUP_KEYS = 500;
const MAX_LIVE_FILES = 2000;

const DetectionSchema = t.Object({
	startSeconds: t.Number({ minimum: 0 }),
	endSeconds: t.Number({ minimum: 0 }),
	confidence: t.Number({ minimum: 0, maximum: 1 }),
});

const FingerprintSchema = t.Object({
	schema: t.Literal(1),
	mediaFileId: t.String(),
	groupKey: t.String(),
	revisionKey: t.String(),
	windowSeconds: t.Number({ minimum: 0 }),
	durationSeconds: t.Number({ minimum: 0 }),
	envelope: t.Array(t.Number()),
	intro: t.Union([DetectionSchema, t.Null()]),
	credits: t.Union([DetectionSchema, t.Null()]),
	createdAt: t.String(),
});

type Fingerprint = Static<typeof FingerprintSchema>;

const LastAnalysisSchema = t.Object({
	mediaFileId: t.String(),
	status: t.String(),
	at: t.String(),
});

const StatusStateSchema = t.Object({
	lastAnalysis: t.Union([LastAnalysisSchema, t.Null()]),
});

type StatusState = Static<typeof StatusStateSchema>;

const StatusResponseSchema = t.Object({
	pluginId: t.String(),
	version: t.String(),
	autoRun: t.Boolean(),
	minConfidence: t.Number(),
	cacheKeys: t.Integer({ minimum: 0 }),
	introDetections: t.Integer({ minimum: 0 }),
	creditsDetections: t.Integer({ minimum: 0 }),
	lastAnalysis: t.Union([LastAnalysisSchema, t.Null()]),
});

const AnalyzeBodySchema = t.Object({
	mediaFileId: t.String({ minLength: 1 }),
});

const AnalyzeResponseSchema = t.Object({
	mediaFileId: t.String(),
	jobId: t.String(),
	dedupeKey: t.String(),
	forced: t.Boolean(),
});

interface Settings {
	autoRun: boolean;
	minConfidence: number;
	maxIntroSeconds: number;
	maxCreditsSeconds: number;
	windowSeconds: number;
	verbose: boolean;
}

interface AnalyzeData {
	mediaFileId: string;
	force?: boolean | undefined;
}

interface BackfillData {
	limit?: number | undefined;
	maxFiles?: number | undefined;
}

interface CleanupData {
	maxKeys?: number | undefined;
	maxLiveFiles?: number | undefined;
}

interface AnalysisResult {
	status: "analyzed" | "cached" | "skipped" | "error";
	mediaFileId: string;
	reason?: string | undefined;
	markers?: number | undefined;
}

interface BackfillResult {
	scanned: number;
	enqueued: number;
	aborted: boolean;
}

interface CleanupResult {
	inspected: number;
	removed: number;
	aborted: boolean;
}

interface MarkerSpec {
	type: "intro" | "credits";
	startSeconds: number;
	endSeconds: number;
	label: string;
	source: "automatic";
}

let activeHost: PluginHost<IntroDetectConfig> | undefined;

function log(level: "debug" | "info" | "warn", message: string, details?: Record<string, unknown>): void {
	const host = activeHost;
	if (host === undefined) return;
	const logger = host.logger;
	if (level === "debug") {
		if (settings(host).verbose) logger.debug(message, details);
		return;
	}
	if (level === "warn") logger.warn(message, details);
	else logger.info(message, details);
}

function numberSetting(value: unknown, fallback: number, min: number, max?: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	const bounded = Math.max(min, value);
	return max === undefined ? bounded : Math.min(max, bounded);
}

function booleanSetting(value: unknown, fallback: boolean): boolean {
	return typeof value === "boolean" ? value : fallback;
}

function settings(host: PluginHost<IntroDetectConfig>): Settings {
	const current = host.config;
	return {
		autoRun: booleanSetting(current.autoRun, DEFAULTS.autoRun),
		minConfidence: numberSetting(current.minConfidence, DEFAULTS.minConfidence, 0, 1),
		maxIntroSeconds: numberSetting(current.maxIntroSeconds, DEFAULTS.maxIntroSeconds, 0),
		maxCreditsSeconds: numberSetting(current.maxCreditsSeconds, DEFAULTS.maxCreditsSeconds, 0),
		windowSeconds: numberSetting(current.analysisWindowSeconds, DEFAULTS.analysisWindowSeconds, 0.05),
		verbose: booleanSetting(current.verbose, DEFAULTS.verbose),
	};
}

function jsonBytes(value: unknown): number {
	return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

async function readFingerprint(host: PluginHost<IntroDetectConfig>, key: string): Promise<Fingerprint | undefined> {
	try {
		return await readStored(host.storage, key, FingerprintSchema);
	} catch {
		log("warn", "intro-detect: skipping unreadable cache entry", { key });
		return undefined;
	}
}

async function noteAnalysis(host: PluginHost<IntroDetectConfig>, mediaFileId: string, status: string): Promise<void> {
	try {
		await updateStored(host.storage, STATUS_KEY, StatusStateSchema, () => ({
			lastAnalysis: { mediaFileId, status, at: new Date().toISOString() },
		}));
	} catch {
		log("warn", "intro-detect: could not record analysis status", { mediaFileId, status });
	}
}

async function enqueueAnalysis(
	host: PluginHost<IntroDetectConfig>,
	mediaFileId: string,
	force: boolean,
): Promise<{ jobId: string; dedupeKey: string }> {
	const dedupeKey = dedupeKeyFor(mediaFileId);
	const handle = await host.jobs.enqueue(ANALYZE_JOB, { mediaFileId, force }, { dedupeKey });
	return { jobId: handle.id, dedupeKey };
}

async function resolveGroupKey(host: PluginHost<IntroDetectConfig>, mediaFileId: string, metadataId: string): Promise<string> {
	try {
		const bySeason = await host.media.listEpisodeFilesBySeason();
		for (const [seasonId, files] of bySeason) {
			if (files.some((file) => file.mediaFileId === mediaFileId)) return `season:${seasonId}`;
		}
	} catch {
		log("debug", "intro-detect: season grouping unavailable, using metadata grouping", { mediaFileId });
	}
	return `metadata:${metadataId}`;
}

async function loadSiblings(
	host: PluginHost<IntroDetectConfig>,
	groupKey: string,
	currentMediaFileId: string,
	windowSeconds: number,
): Promise<SiblingEnvelope[]> {
	const keys = await host.storage.list(CACHE_PREFIX);
	const siblings: SiblingEnvelope[] = [];
	for (const key of keys.slice(0, MAX_CACHE_KEYS)) {
		const cached = await readFingerprint(host, key);
		if (cached === undefined) continue;
		if (cached.mediaFileId === currentMediaFileId || cached.groupKey !== groupKey) continue;
		if (Math.abs(cached.windowSeconds - windowSeconds) > 1e-6) continue;
		siblings.push({ mediaFileId: cached.mediaFileId, envelope: dequantizeEnvelope(cached.envelope) });
		if (siblings.length >= MAX_SIBLINGS) break;
	}
	return siblings;
}

function makeFingerprint(input: {
	mediaFileId: string;
	groupKey: string;
	revisionKey: string;
	windowSeconds: number;
	durationSeconds: number;
	normalized: readonly number[];
	intro: SegmentDetection | null;
	credits: SegmentDetection | null;
}): Fingerprint {
	let envelope = quantizeEnvelope(input.normalized, MAX_ENVELOPE_SAMPLES);
	const build = (): Fingerprint => ({
		schema: 1,
		mediaFileId: input.mediaFileId,
		groupKey: input.groupKey,
		revisionKey: input.revisionKey,
		windowSeconds: input.windowSeconds,
		durationSeconds: input.durationSeconds,
		envelope,
		intro: input.intro,
		credits: input.credits,
		createdAt: new Date().toISOString(),
	});

	let fingerprint = build();
	while (jsonBytes(fingerprint) > SAFE_FINGERPRINT_BYTES && envelope.length > 64) {
		envelope = envelope.filter((_value, index) => index % 2 === 0);
		fingerprint = build();
	}
	return fingerprint;
}

/**
 * `host.markers.set` replaces only markers owned by this plugin; user markers
 * and markers from other plugins are left untouched by the host.
 */
async function writeMarkers(
	host: PluginHost<IntroDetectConfig>,
	mediaFileId: string,
	detection: DetectionResult,
	minConfidence: number,
): Promise<number> {
	const markers: MarkerSpec[] = [];
	if (detection.intro !== null && detection.intro.confidence >= minConfidence) {
		markers.push({
			type: "intro",
			startSeconds: detection.intro.startSeconds,
			endSeconds: detection.intro.endSeconds,
			label: "Intro",
			source: "automatic",
		});
	}
	if (detection.credits !== null && detection.credits.confidence >= minConfidence) {
		markers.push({
			type: "credits",
			startSeconds: detection.credits.startSeconds,
			endSeconds: detection.credits.endSeconds,
			label: "Credits",
			source: "automatic",
		});
	}
	await host.markers.set(mediaFileId, markers);
	return markers.length;
}

async function analyze(host: PluginHost<IntroDetectConfig>, data: AnalyzeData): Promise<AnalysisResult> {
	const mediaFileId = data.mediaFileId;
	if (typeof mediaFileId !== "string" || mediaFileId.length === 0) {
		return { status: "skipped", mediaFileId: "", reason: "invalid_media_file_id" };
	}

	try {
		const current = settings(host);
		const file = await host.media.get(mediaFileId);
		if (file === null) {
			await noteAnalysis(host, mediaFileId, "skipped");
			return { status: "skipped", mediaFileId, reason: "media_file_not_found" };
		}
		if (file.filePath === undefined || file.filePath.length === 0) {
			await noteAnalysis(host, mediaFileId, "skipped");
			return { status: "skipped", mediaFileId, reason: "missing_file_path" };
		}

		const revision: PluginMediaRevision | null = await host.media.getRevision(mediaFileId);
		const revisionKey = revisionFingerprint(revision);
		const key = cacheKeyFor(mediaFileId, revisionKey);
		const cached = await readFingerprint(host, key);
		if (cached !== undefined && data.force !== true) {
			const markers = await writeMarkers(host, mediaFileId, { intro: cached.intro, credits: cached.credits }, current.minConfidence);
			await noteAnalysis(host, mediaFileId, "cached");
			return { status: "cached", mediaFileId, markers };
		}

		const output = await host.ffmpeg.runAnalyse(["-i", file.filePath, "-vn", "-ac", "1", "-ar", "16000", "-f", "s16le", "-"], {
			captureStdout: true,
			timeoutMs: FFMPEG_TIMEOUT_MS,
			maxStdoutBytes: MAX_STDOUT_BYTES,
		});
		if (output.exitCode !== 0) {
			await noteAnalysis(host, mediaFileId, "error");
			return { status: "error", mediaFileId, reason: `ffmpeg_exit_${output.exitCode}` };
		}
		const pcm = output.stdout;
		if (!(pcm instanceof Uint8Array) || pcm.byteLength < 4) {
			await noteAnalysis(host, mediaFileId, "error");
			return { status: "error", mediaFileId, reason: "no_pcm_output" };
		}

		const windows = pcmToEnergyWindows(pcm, current.windowSeconds);
		const normalized = normalizeEnvelope(windows);
		const groupKey = await resolveGroupKey(host, mediaFileId, file.metadataId);
		const siblings = await loadSiblings(host, groupKey, mediaFileId, current.windowSeconds);
		const detected = detectSegments(normalized, siblings, {
			windowSeconds: current.windowSeconds,
			maxIntroSeconds: current.maxIntroSeconds,
			maxCreditsSeconds: current.maxCreditsSeconds,
		});
		const filtered: DetectionResult = {
			intro: detected.intro !== null && detected.intro.confidence >= current.minConfidence ? detected.intro : null,
			credits: detected.credits !== null && detected.credits.confidence >= current.minConfidence ? detected.credits : null,
		};
		const markers = await writeMarkers(host, mediaFileId, filtered, current.minConfidence);
		const durationSeconds = Math.round((pcm.byteLength / (SAMPLE_RATE_HZ * 2)) * 100) / 100;
		const fingerprint = makeFingerprint({
			mediaFileId,
			groupKey,
			revisionKey,
			windowSeconds: current.windowSeconds,
			durationSeconds,
			normalized,
			intro: filtered.intro,
			credits: filtered.credits,
		});
		await updateStored(host.storage, key, FingerprintSchema, () => fingerprint);
		await noteAnalysis(host, mediaFileId, "analyzed");

		if (current.verbose) {
			log("debug", "intro-detect: analysis complete", {
				mediaFileId,
				windows: windows.length,
				siblings: siblings.length,
				markers,
			});
		}
		return { status: "analyzed", mediaFileId, markers };
	} catch (error) {
		log("warn", "intro-detect: analysis failed", { mediaFileId });
		await noteAnalysis(host, mediaFileId, "error");
		return { status: "error", mediaFileId, reason: error instanceof Error ? error.message : String(error) };
	}
}

async function backfill(host: PluginHost<IntroDetectConfig>, job: PluginJobContext<BackfillData>): Promise<BackfillResult> {
	const data = job.data;
	const isAborted = (): boolean => job.signal.aborted;
	const limit = numberSetting(data.limit, PAGE_SIZE, 1, 500);
	const maxFiles = numberSetting(data.maxFiles, MAX_BACKFILL_FILES, 1, 20_000);
	let offset = 0;
	let scanned = 0;
	let enqueued = 0;

	while (scanned < maxFiles && !isAborted()) {
		const page = await host.media.listAllMediaFiles({ limit, offset });
		if (page.length === 0) break;
		for (const info of page) {
			if (isAborted() || scanned >= maxFiles) break;
			await enqueueAnalysis(host, info.mediaFileId, false);
			scanned += 1;
			enqueued += 1;
		}
		offset += page.length;
		await job.updateProgress?.(Math.min(99, Math.round((100 * scanned) / maxFiles)));
		if (page.length < limit) break;
	}
	await job.updateProgress?.(100);

	return { scanned, enqueued, aborted: isAborted() };
}

async function cleanup(host: PluginHost<IntroDetectConfig>, job: PluginJobContext<CleanupData>): Promise<CleanupResult> {
	const data = job.data;
	const isAborted = (): boolean => job.signal.aborted;
	const keyLimit = numberSetting(data.maxKeys, MAX_CLEANUP_KEYS, 1, 5000);
	const liveFileLimit = numberSetting(data.maxLiveFiles, MAX_LIVE_FILES, 1, 10_000);
	const keys = (await host.storage.list(CACHE_PREFIX)).slice(0, keyLimit);
	const entries: Array<{ key: string; record: Fingerprint }> = [];
	for (const key of keys) {
		const record = await readFingerprint(host, key);
		if (record !== undefined) entries.push({ key, record });
	}

	const cachedIds = new Set(entries.map((entry) => entry.record.mediaFileId));
	const liveIds = new Set<string>();
	let offset = 0;
	while (liveIds.size < cachedIds.size && liveIds.size < liveFileLimit && !isAborted()) {
		const page = await host.media.listAllMediaFiles({ limit: PAGE_SIZE, offset });
		if (page.length === 0) break;
		for (const info of page) {
			if (cachedIds.has(info.mediaFileId)) liveIds.add(info.mediaFileId);
		}
		offset += page.length;
		if (page.length < PAGE_SIZE) break;
	}

	let removed = 0;
	for (const entry of entries) {
		if (isAborted()) break;
		const revision: PluginMediaRevision | null = await host.media.getRevision(entry.record.mediaFileId);
		if (isStaleFingerprint(entry.record, liveIds, revisionFingerprint(revision))) {
			await host.storage.delete(entry.key);
			removed += 1;
		}
	}

	return { inspected: entries.length, removed, aborted: isAborted() };
}

async function statusPayload(host: PluginHost<IntroDetectConfig>) {
	const current = settings(host);
	const keys = await host.storage.list(CACHE_PREFIX);
	let introDetections = 0;
	let creditsDetections = 0;
	for (const key of keys.slice(0, MAX_CACHE_KEYS)) {
		const record = await readFingerprint(host, key);
		if (record?.intro != null) introDetections += 1;
		if (record?.credits != null) creditsDetections += 1;
	}
	const state: StatusState = await updateStored(host.storage, STATUS_KEY, StatusStateSchema, (value) => value ?? { lastAnalysis: null });

	return {
		pluginId: PLUGIN_ID,
		version: PLUGIN_VERSION,
		autoRun: current.autoRun,
		minConfidence: current.minConfidence,
		cacheKeys: keys.length,
		introDetections,
		creditsDetections,
		lastAnalysis: state.lastAnalysis,
	};
}

export default definePlugin(config, {
	async setup(host) {
		activeHost = host;
		const current = settings(host);
		log("info", "intro-detect: setup", { autoRun: current.autoRun, windowSeconds: current.windowSeconds });

		const registerRoute = async (definition: PluginHttpRoute): Promise<void> => {
			await host.routes.register(definition);
		};

		await registerRoute(
			route({
				method: "GET",
				path: "/status",
				access: "admin",
				response: StatusResponseSchema,
				handler: async () => ok(await statusPayload(host)),
			}),
		);

		await registerRoute(
			route({
				method: "POST",
				path: "/analyze",
				access: "user",
				body: AnalyzeBodySchema,
				response: AnalyzeResponseSchema,
				handler: async ({ body }) => {
					const { jobId, dedupeKey } = await enqueueAnalysis(host, body.mediaFileId, true);
					await noteAnalysis(host, body.mediaFileId, "queued");
					return ok({ mediaFileId: body.mediaFileId, jobId, dedupeKey, forced: true });
				},
			}),
		);

		await host.jobs.register<AnalyzeData, AnalysisResult>({
			name: ANALYZE_JOB,
			title: "Analyze intro/credits",
			description: "Extract a mono audio envelope, compare it with cached sibling episodes and write intro/credits markers.",
			options: { attempts: 1, removeOnComplete: true, timeoutMs: FFMPEG_TIMEOUT_MS + 30_000 },
			handler: (job) => analyze(host, job.data),
		});

		await host.jobs.register<BackfillData, BackfillResult>({
			name: BACKFILL_JOB,
			title: "Backfill intro detection",
			description: "Enqueue intro analysis for every media file in bounded pages.",
			options: { attempts: 1 },
			handler: (job) => backfill(host, job),
		});

		await host.jobs.register<CleanupData, CleanupResult>({
			name: CLEANUP_JOB,
			title: "Cleanup intro cache",
			description: "Remove cached fingerprints for missing files or changed source revisions.",
			options: { attempts: 1 },
			handler: (job) => cleanup(host, job),
		});

		await host.tasks.register({
			id: CLEANUP_TASK,
			name: CLEANUP_TASK,
			description: "Daily bounded cleanup of stale intro-detection cache entries.",
			defaultTriggers: [{ id: `${CLEANUP_TASK}.daily`, type: "daily", timeOfDay: "03:00" }],
			run: async () => {
				const result = await cleanup(host, {
					taskId: CLEANUP_TASK,
					name: CLEANUP_TASK,
					data: {},
					attempt: 1,
					signal: new AbortController().signal,
					logger: host.logger,
				});
				return `cleanup-intros: removed ${result.removed} of ${result.inspected} cache entries`;
			},
		});

		const enqueueFromEvent = async (mediaFileId: string): Promise<void> => {
			if (!settings(host).autoRun) return;
			try {
				await enqueueAnalysis(host, mediaFileId, false);
			} catch {
				log("warn", "intro-detect: could not enqueue analysis from event", { mediaFileId });
			}
		};

		host.events.on("media.file.ready", (payload) => enqueueFromEvent(payload.mediaFileId));
		host.events.on("media.file.technical-data-updated", (payload) => enqueueFromEvent(payload.mediaFileId));
	},
});
