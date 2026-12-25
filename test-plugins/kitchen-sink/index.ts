import type { PluginMediaFile } from "@reelvault/sdk/common";
import {
	createWebhookVerifier,
	definePlugin,
	type MediaAnalyzer,
	type MetadataProvider,
	ok,
	PLUGIN_EVENT_NAMES,
	type PluginAccessContext,
	type PluginAccessPolicy,
	type PluginAuthProvider,
	type PluginCapabilityName,
	type PluginHost,
	type PluginHttpResponse,
	type PluginHttpRoute,
	type PluginJobContext,
	type PluginJobRegistration,
	type PluginNotificationChannel,
	type ProviderMetadataResult,
	type ProviderSearchResult,
	readStored,
	route,
	sse,
	type Static,
	type SubtitleProvider,
	t,
	updateStored,
	type WebhookVerifier,
} from "@reelvault/sdk/plugin";

import { config, type KitchenSinkConfig } from "./config";

/** Custom plugin error codes are accepted on the wire but not in the SDK's catalogued ErrorCode union. */
function failWithCode(
	status: number,
	code: string,
	params?: Readonly<Record<string, string | number | boolean | null | undefined>>,
): PluginHttpResponse {
	const defined = params ? Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined)) : undefined;
	return {
		status,
		body: {
			type: "about:blank",
			status,
			statusCode: status,
			code,
			...(defined && Object.keys(defined).length > 0 ? { params: defined } : {}),
		},
	};
}

/** The exact capability set used by the backend, mirrored by `plugin.json`. */
export const DECLARED_CAPABILITIES = [
	"metadataProvider",
	"subtitleProvider",
	"mediaAnalyzer",
	"httpRoute",
	"httpPublicRoute",
	"storage",
	"jobs",
	"eventHandler",
	"notification",
	"notificationChannel",
	"mediaRead",
	"metadataRead",
	"artifactsRead",
	"artifactsWrite",
	"ffmpegRun",
	"markers",
	"accessPolicy",
	"playbackAuthorize",
	"authProvider",
	"realtimeRooms",
	"searchHooks",
	"pluginService",
] as const satisfies readonly PluginCapabilityName[];

const IDS = {
	metadata: "kitchensink.metadata",
	subtitles: "kitchensink.subtitles",
	analyzer: "kitchensink.analyzer",
	auth: "kitchensink.auth",
	channel: "kitchensink.channel",
	access: "kitchensink.access",
	service: "org.reelvault.test.kitchen-sink.probe",
	search: "kitchensink.search",
} as const;

const STATE_KEY = "kitchensink.state";
const BLOB_KEY = "kitchensink.blob";
const ROOM_PING = "kitchensink.room.ping";
const FIXTURE_TITLE = "Kitchen Sink Title";
const SSE_EVENTS = [
	{ index: 1, event: "kitchensink.tick" },
	{ index: 2, event: "kitchensink.tick" },
	{ index: 3, event: "kitchensink.tick" },
] as const;

const StoredState = t.Object({
	count: t.Integer(),
	label: t.String(),
	updatedAt: t.String(),
});

type StoredState = Static<typeof StoredState>;

interface ProbeJobData {
	message: string;
}

/** The in-process service this fixture publishes and resolves via `host.services`. */
interface ProbeService {
	ping(): string;
	readonly startedAt: number;
}

interface Registrations {
	routes: string[];
	providers: string[];
	subtitleProviders: string[];
	analyzers: string[];
	channels: string[];
	policies: string[];
	authProviders: string[];
	jobs: string[];
	operations: string[];
	playback: boolean;
}

const registrations: Registrations = {
	routes: [],
	providers: [],
	subtitleProviders: [],
	analyzers: [],
	channels: [],
	policies: [],
	authProviders: [],
	jobs: [],
	operations: [],
	playback: false,
};

let setupHost: PluginHost<KitchenSinkConfig> | undefined;
let installedAccessPolicy: PluginAccessPolicy | undefined;
let installedAnalyzer: MediaAnalyzer | undefined;
let webhookVerifier: WebhookVerifier | null = null;

function resetRegistrations(): void {
	registrations.routes = [];
	registrations.providers = [];
	registrations.subtitleProviders = [];
	registrations.analyzers = [];
	registrations.channels = [];
	registrations.policies = [];
	registrations.authProviders = [];
	registrations.jobs = [];
	registrations.operations = [];
	registrations.playback = false;
}

type LogLevel = "debug" | "info" | "warn";

function log(level: LogLevel, message: string, details?: Record<string, unknown>): void {
	const logger = setupHost?.logger;
	if (!logger) return;

	if (level === "debug") logger.debug(message, details);
	else if (level === "warn") logger.warn(message, details);
	else logger.info(message, details);
}

function summary(): Record<string, unknown> {
	return {
		label: setupHost?.config.label ?? "kitchen-sink",
		verbose: setupHost?.config.verbose ?? false,
		events: PLUGIN_EVENT_NAMES.length,
		routes: [...registrations.routes],
		providers: [...registrations.providers],
		subtitleProviders: [...registrations.subtitleProviders],
		analyzers: [...registrations.analyzers],
		channels: [...registrations.channels],
		policies: [...registrations.policies],
		authProviders: [...registrations.authProviders],
		jobs: [...registrations.jobs],
		operations: [...registrations.operations],
		playback: registrations.playback,
		service: IDS.service,
		webhookVerification: webhookVerifier === null ? "skipped" : "required",
	};
}

function toHex(bytes: Uint8Array): string {
	let hex = "";
	for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");

	return hex;
}

async function* sseEvents(): AsyncGenerator<(typeof SSE_EVENTS)[number]> {
	for (const event of SSE_EVENTS) {
		await Promise.resolve();
		yield event;
	}
}

function metadataProvider(): MetadataProvider {
	return {
		id: IDS.metadata,
		name: "Kitchen Sink Metadata",
		version: "1.0.0",
		supportedTypes: ["movie", "tv_show"],
		initialize: (context) => {
			context.logger.info("Kitchen Sink metadata provider initialized");
		},
		search: (type, query) =>
			Promise.resolve<ProviderSearchResult[]>([
				{
					externalId: `kitchensink:${type}:${query}`,
					title: FIXTURE_TITLE,
					releaseDate: "1971-01-01",
				},
			]),
		getDetails: (_type, externalId) =>
			Promise.resolve<ProviderMetadataResult>({
				externalId,
				title: FIXTURE_TITLE,
				releaseDate: "1971-01-01",
			}),
		getSeasonDetails: () => Promise.resolve(null),
		getEpisodeDetails: () => Promise.resolve(null),
	};
}

function subtitleProvider(): SubtitleProvider {
	const subtitleId = "kitchensink-srt-en";
	const srt = "1\n00:00:00,000 --> 00:00:01,000\nKitchen Sink\n\n";

	return {
		id: IDS.subtitles,
		name: "Kitchen Sink Subtitles",
		version: "1.0.0",
		initialize: (context) => {
			context.logger.info("Kitchen Sink subtitle provider initialized");
		},
		search: () => Promise.resolve([{ id: subtitleId, language: "en", label: "Kitchen Sink subtitle", format: "srt" }]),
		download: (id) => {
			if (id !== subtitleId) return Promise.resolve(null);

			return Promise.resolve({
				id,
				language: "en",
				label: "Kitchen Sink subtitle",
				format: "srt",
				content: new TextEncoder().encode(srt),
			});
		},
	};
}

function notificationChannel(): PluginNotificationChannel {
	return {
		id: IDS.channel,
		deliver: (notification) => {
			log("info", "Notification channel delivery", {
				id: notification.id,
				userId: notification.userId,
				type: notification.type,
				title: notification.title,
			});

			return Promise.resolve();
		},
	};
}

function authProvider(): PluginAuthProvider {
	return {
		id: IDS.auth,
		displayName: "Kitchen Sink (no authentication)",
		authenticate: () => {
			log("info", "Auth provider consulted (returning null)");
			return Promise.resolve(null);
		},
	};
}

function abstainingAccessPolicy(): PluginAccessPolicy {
	return {
		id: IDS.access,
		beforeAccess: (context) => {
			log("debug", "Access policy consulted (abstaining)", {
				userId: context.userId,
				resource: context.resource,
				mediaFileId: context.mediaFileId,
			});

			return;
		},
	};
}

export default definePlugin(config, {
	async setup(host) {
		setupHost = host;
		resetRegistrations();
		log("info", "setup started", { label: host.config.label, verbose: host.config.verbose });

		// Service values are trusted in-process objects owned by the provider, not a
		// sandbox: the host does not clone, validate or time-box them, and consumers
		// must never treat a resolved value as isolated data.
		host.services.provide<ProbeService>(
			{ id: "org.reelvault.test.kitchen-sink.probe", version: "1.0.0" },
			{ ping: () => "pong", startedAt: Date.now() },
		);
		const probeService = host.services.get<ProbeService>("org.reelvault.test.kitchen-sink.probe", "^1.0.0");
		log("info", "Plugin service probe resolved", { id: IDS.service, ping: probeService?.ping() ?? null });

		const probeJob: PluginJobRegistration<ProbeJobData> = await host.jobs.register<ProbeJobData>({
			title: "Kitchen Sink probe job",
			description: "Logs a harmless message when enqueued by POST /job.",
			options: { attempts: 1, removeOnComplete: true },
			handler: (job: PluginJobContext<ProbeJobData>) => {
				log("info", "Probe job executed", { taskId: job.taskId, message: job.data.message });

				return { handled: true, message: job.data.message };
			},
		});
		registrations.jobs.push(probeJob.id);

		const scheduledJob = await host.jobs.register({
			title: "Kitchen Sink scheduled tick",
			description: "A harmless Kitchen Sink tick registered with a one-hour interval trigger.",
			triggers: [{ type: "interval", intervalMinutes: 60 }],
			handler: (job: PluginJobContext) => {
				log("info", "Scheduled probe tick", { taskId: job.taskId });

				return "kitchensink.task tick";
			},
		});
		registrations.jobs.push(scheduledJob.id);

		webhookVerifier =
			typeof host.config.webhookSecret === "string" && host.config.webhookSecret.length > 0
				? createWebhookVerifier({ secret: host.config.webhookSecret })
				: null;

		for (const eventName of PLUGIN_EVENT_NAMES) {
			host.events.on(eventName, (payload) => {
				log("debug", "Kitchen Sink event", {
					event: eventName,
					payload: host.config.verbose ? payload : { eventId: payload.eventId, correlationId: payload.correlationId },
				});
			});
		}
		host.events.on("media.file.ready", async (payload) => {
			if (!host.config.enqueueOnReady) return;

			log("info", "Enqueued probe job from media.file.ready", { mediaFileId: payload.mediaFileId });
			try {
				await probeJob.enqueue({ message: `ready:${payload.mediaFileId}` }, { dedupeKey: `${probeJob.name}:ready` });
			} catch (error: unknown) {
				log("warn", "media.file.ready enqueue failed", { error: String(error) });
			}
		});

		const addRoute = async (definition: PluginHttpRoute): Promise<void> => {
			await host.routes.register(definition);
			registrations.routes.push(`${definition.method} ${definition.path}`);
		};

		await addRoute(
			route({
				method: "GET",
				path: "/status",
				access: "user",
				handler: () => {
					// Again trusted, in-process: only call the known fixture method,
					// never hand the raw object to an untrusted boundary.
					const resolvedProbe = host.services.get<ProbeService>("org.reelvault.test.kitchen-sink.probe", "^1.0.0");
					const statusProbe = resolvedProbe === undefined ? null : { ping: resolvedProbe.ping(), startedAt: resolvedProbe.startedAt };
					log("debug", "GET /status", { id: IDS.service, probeService: statusProbe });

					return ok({ ...summary(), probeService: statusProbe });
				},
			}),
		);

		await addRoute(
			route({
				method: "GET",
				path: "/admin",
				access: "admin",
				handler: ({ user }) => ok({ role: user.role, label: host.config.label }),
			}),
		);

		await addRoute(
			route({
				method: "POST",
				path: "/echo",
				access: "user",
				body: t.Object({ message: t.String(), tags: t.Optional(t.Array(t.String())) }),
				handler: ({ body, user }) => {
					log("debug", "POST /echo", { userId: user.id, message: body.message });
					return ok(body);
				},
			}),
		);

		await addRoute(
			route({
				method: "POST",
				path: "/raw",
				access: "public",
				handler: async ({ rawBody, headers }) => {
					const bytes = rawBody === undefined ? new Uint8Array() : new Uint8Array(rawBody);
					if (webhookVerifier) {
						const verification = await webhookVerifier.verify({ headers, body: bytes });
						if (!verification.ok) return failWithCode(401, "kitchensink.signature_invalid", { code: verification.code });
					}
					const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));

					return ok({
						received: new TextDecoder().decode(bytes),
						length: bytes.byteLength,
						sha256: toHex(digest),
						verification: webhookVerifier === null ? "skipped" : "ok",
					});
				},
			}),
		);

		await addRoute(
			route({
				method: "GET",
				path: "/sse",
				access: "user",
				handler: () => sse(sseEvents()),
			}),
		);

		await addRoute(
			route({
				method: "GET",
				path: "/storage",
				access: "user",
				handler: async () => {
					const state = await readStored(host.storage, STATE_KEY, StoredState);

					return ok(state ?? { count: 0, label: "", updatedAt: "" });
				},
			}),
		);

		await addRoute(
			route({
				method: "POST",
				path: "/storage",
				access: "user",
				body: t.Object({ label: t.Optional(t.String()), updatedAt: t.Optional(t.String()) }),
				handler: async ({ body }) => {
					const state: StoredState = await updateStored(host.storage, STATE_KEY, StoredState, (current) => ({
						count: (current?.count ?? 0) + 1,
						label: body.label ?? "kitchen-sink",
						updatedAt: body.updatedAt ?? new Date().toISOString(),
					}));

					return ok(state);
				},
			}),
		);

		await addRoute(
			route({
				method: "POST",
				path: "/blob",
				access: "user",
				body: t.Object({ text: t.String(), contentType: t.Optional(t.String()) }),
				handler: async ({ body }) => {
					const metadata = await host.storage.putBlob(BLOB_KEY, new TextEncoder().encode(body.text), {
						contentType: body.contentType ?? "text/plain",
						expiresInMs: 5 * 60 * 1000,
					});

					return ok({ key: metadata.key, contentType: metadata.contentType, size: metadata.size });
				},
			}),
		);

		await addRoute(
			route({
				method: "GET",
				path: "/blob",
				access: "user",
				handler: async () => {
					const blob = await host.storage.getBlob(BLOB_KEY);
					if (!blob) return failWithCode(404, "kitchensink.blob_missing");

					return ok({
						text: new TextDecoder().decode(new Uint8Array(await blob.content.arrayBuffer())),
						contentType: blob.contentType,
						size: blob.size,
					});
				},
			}),
		);

		await addRoute(
			route({
				method: "POST",
				path: "/markers",
				access: "user",
				body: t.Object({
					mediaFileId: t.String(),
					startSeconds: t.Optional(t.Number({ minimum: 0 })),
					endSeconds: t.Optional(t.Number({ minimum: 0 })),
				}),
				handler: async ({ body }) => {
					const startSeconds = body.startSeconds ?? 5;
					const endSeconds = body.endSeconds ?? 10;
					if (endSeconds < startSeconds) return failWithCode(400, "kitchensink.invalid_marker", { startSeconds, endSeconds });

					const markers = await host.markers.set(body.mediaFileId, [
						{ type: "chapter", startSeconds, endSeconds, label: "Kitchen Sink", source: "plugin" },
					]);

					return ok({ mediaFileId: body.mediaFileId, markers });
				},
			}),
		);

		await addRoute(
			route({
				method: "POST",
				path: "/notify",
				access: "user",
				body: t.Object({ message: t.Optional(t.String()) }),
				handler: async ({ body, user }) => {
					await host.notifications.create({
						userId: user.id,
						profileId: user.profileId,
						type: "kitchensink.probe",
						title: "Kitchen Sink notification",
						message: body.message ?? "Sent by the Kitchen Sink fixture.",
						data: { source: "kitchen-sink" },
					});

					return ok({ created: true, userId: user.id });
				},
			}),
		);

		await addRoute(
			route({
				method: "GET",
				path: "/artifacts",
				access: "user",
				query: t.Object({ mediaFileId: t.String() }),
				handler: async ({ query }) => ok({ artifacts: await host.artifacts.list(query.mediaFileId) }),
			}),
		);

		await addRoute(
			route({
				method: "POST",
				path: "/artifact",
				access: "user",
				body: t.Object({ mediaFileId: t.String() }),
				handler: async ({ body }) => {
					const artifact = await host.artifacts.write({
						mediaFileId: body.mediaFileId,
						kind: "preview",
						contentType: "application/json",
						content: new TextEncoder().encode('{"fixture":true}'),
					});

					return ok({ artifact });
				},
			}),
		);

		await addRoute(
			route({
				method: "POST",
				path: "/job",
				access: "user",
				body: t.Object({ message: t.Optional(t.String()) }),
				handler: async ({ body }) => {
					const handle = await probeJob.enqueue({ message: body.message ?? "probe" }, { dedupeKey: probeJob.name });

					return ok({ id: handle.id, name: handle.name });
				},
			}),
		);

		const openRoom = (roomId: string) => host.realtime.rooms.open(roomId, { maxMembers: 4, metadata: { source: "kitchen-sink" } });
		const roomMembers = (roomId: string) =>
			openRoom(roomId)
				.members()
				.map((member) => ({ userId: member.userId, profileId: member.profileId ?? null, online: member.online }));

		await addRoute(
			route({
				method: "GET",
				path: "/room",
				access: "user",
				query: t.Object({ roomId: t.String() }),
				handler: ({ query }) => ok({ roomId: query.roomId, members: roomMembers(query.roomId) }),
			}),
		);

		await addRoute(
			route({
				method: "POST",
				path: "/room/join",
				access: "user",
				body: t.Object({ roomId: t.String(), userId: t.String(), profileId: t.Optional(t.String()) }),
				handler: ({ body }) => {
					const room = openRoom(body.roomId);
					room.addMember({
						userId: body.userId,
						...(body.profileId === undefined ? {} : { profileId: body.profileId }),
					});

					return ok({ roomId: body.roomId, members: roomMembers(body.roomId) });
				},
			}),
		);

		await addRoute(
			route({
				method: "POST",
				path: "/room/send",
				access: "user",
				body: t.Object({ roomId: t.String(), message: t.String() }),
				handler: ({ body }) => {
					openRoom(body.roomId).send(ROOM_PING, { message: body.message });

					return ok({ roomId: body.roomId, sent: true, type: ROOM_PING });
				},
			}),
		);

		installedAccessPolicy = abstainingAccessPolicy();
		host.access.register(installedAccessPolicy);
		registrations.policies.push(installedAccessPolicy.id);

		await addRoute(
			route({
				method: "POST",
				path: "/access",
				access: "user",
				body: t.Object({ userId: t.String(), mediaFileId: t.Optional(t.String()) }),
				handler: async ({ body, user }) => {
					const context: PluginAccessContext = {
						userId: body.userId,
						profileId: user.profileId,
						resource: "stream",
						action: "play",
						...(body.mediaFileId === undefined ? {} : { mediaFileId: body.mediaFileId }),
					};
					const denial = installedAccessPolicy === undefined ? undefined : await installedAccessPolicy.beforeAccess(context);

					return ok({ allowed: denial === undefined, denial: denial ?? null });
				},
			}),
		);

		if (host.playback) {
			host.playback.authorize = (context) => {
				log("info", "Playback authorization allowed", { sessionId: context.sessionId, mediaFileId: context.mediaFileId });

				return Promise.resolve({ allowed: true });
			};
			registrations.playback = true;
		} else {
			log("warn", "host.playback is unavailable; no authorization hook installed");
		}

		await addRoute(
			route({
				method: "POST",
				path: "/playback",
				access: "user",
				body: t.Object({ mediaFileId: t.String(), sessionId: t.Optional(t.String()) }),
				handler: async ({ body, user }) => {
					if (!host.playback) return failWithCode(503, "kitchensink.playback_unavailable");

					return ok(
						await host.playback.authorize({
							sessionId: body.sessionId ?? "session-1",
							mediaFileId: body.mediaFileId,
							profileId: user.profileId ?? "",
							userId: user.id,
						}),
					);
				},
			}),
		);

		await addRoute(
			route({
				method: "GET",
				path: "/metadata",
				access: "user",
				query: t.Object({ metadataId: t.String() }),
				handler: async ({ query }) => {
					const item = await host.metadata.get(query.metadataId);
					if (!item) return failWithCode(404, "kitchensink.metadata_missing");

					return ok({ metadataId: item.id, title: item.title, type: item.type });
				},
			}),
		);

		await addRoute(
			route({
				method: "GET",
				path: "/revision",
				access: "user",
				query: t.Object({ mediaFileId: t.String() }),
				handler: async ({ query }) => {
					const revision = await host.media.getRevision(query.mediaFileId);
					if (!revision) return failWithCode(404, "kitchensink.revision_missing");

					return ok(revision);
				},
			}),
		);

		await addRoute(
			route({
				method: "GET",
				path: "/frame",
				access: "user",
				query: t.Object({
					mediaFileId: t.String(),
					timeMs: t.Optional(t.String()),
					format: t.Optional(t.Union([t.Literal("webp"), t.Literal("jpeg")])),
				}),
				handler: async ({ query }) => {
					const parsedTime = query.timeMs === undefined ? Number.NaN : Number(query.timeMs);
					const frame = await host.ffmpeg.extractFrame({
						mediaFileId: query.mediaFileId,
						timeMs: Number.isFinite(parsedTime) && parsedTime >= 0 ? parsedTime : 1000,
						width: 320,
						...(query.format === undefined ? {} : { format: query.format }),
					});

					return ok({
						contentType: frame.contentType,
						bytes: frame.content instanceof Blob ? frame.content.size : frame.content.byteLength,
					});
				},
			}),
		);

		installedAnalyzer = {
			id: IDS.analyzer,
			name: "Kitchen Sink Analyzer",
			version: "1.0.0",
			analyze: () => ({ source: "kitchen-sink" }),
		};
		await host.media.registerAnalyzer(installedAnalyzer);
		registrations.analyzers.push(installedAnalyzer.id);

		await addRoute(
			route({
				method: "GET",
				path: "/analyzer",
				access: "user",
				handler: async () => {
					const active = installedAnalyzer;
					if (!active) return failWithCode(503, "kitchensink.analyzer_missing");

					const media: PluginMediaFile = {
						id: "analyzer-fixture",
						metadataId: "md-fixture",
						fileName: "fixture.mkv",
						available: true,
					};
					const analysis = await active.analyze({ media, logger: host.logger });

					return ok({ id: active.id, name: active.name, version: active.version, analysis: analysis ?? null });
				},
			}),
		);

		await addRoute(
			route({
				method: "GET",
				path: "/search",
				access: "user",
				query: t.Object({ query: t.String() }),
				handler: ({ query }) => {
					log("debug", "GET /search", { query: query.query });

					return ok({
						items: [
							{
								providerId: IDS.search,
								externalId: "kitchensink:fixture",
								mediaType: "movie",
								title: "Kitchen Sink Fixture",
								year: 1971,
								state: "available",
							},
						],
					});
				},
			}),
		);

		await addRoute(
			route({
				method: "GET",
				path: "/pre-roll",
				access: "user",
				query: t.Object({ mediaFileId: t.String() }),
				handler: ({ query }) => {
					log("debug", "GET /pre-roll", { mediaFileId: query.mediaFileId });

					return ok({ entries: [] });
				},
			}),
		);

		await host.providers.register(metadataProvider());
		registrations.providers.push(IDS.metadata);

		await host.subtitles.register(subtitleProvider());
		registrations.subtitleProviders.push(IDS.subtitles);

		const channel = notificationChannel();
		host.notificationChannels.register(channel);
		registrations.channels.push(channel.id);

		if (host.authProviders) {
			const provider = authProvider();
			await host.authProviders.register(provider);
			registrations.authProviders.push(provider.id);
		} else {
			log("warn", "host.authProviders is unavailable; no auth provider registered");
		}

		host.hooks.beforeArtifactCreate(({ candidate }) => {
			log("debug", "hook beforeArtifactCreate", { mediaFileId: candidate.mediaFileId, kind: candidate.kind });
			return;
		});
		host.hooks.beforeMediaRecognition(({ candidate }) => {
			log("debug", "hook beforeMediaRecognition", { title: candidate.title });
			return;
		});
		host.hooks.beforeMetadataSave(({ candidate }) => {
			log("debug", "hook beforeMetadataSave", { title: candidate.title });
			return;
		});

		host.operations.before("search.query", (input) => {
			log("debug", "operation search.query before", { q: input.q });
			return input;
		});
		registrations.operations.push("search.query:before");
		host.operations.after("search.query", (input, output) => {
			log("debug", "operation search.query after", { q: input.q, count: output.data.length });
			return output;
		});
		registrations.operations.push("search.query:after");

		log("info", "setup completed", summary());
	},

	onEnable() {
		log("info", "onEnable");
	},

	onDisable() {
		log("info", "onDisable");
	},

	onUnload() {
		log("info", "onUnload");
	},
});
