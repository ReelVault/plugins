import {
	createWebhookVerifier,
	definePlugin,
	fail,
	type MetadataProvider,
	ok,
	type PluginEventName,
	type PluginHost,
	type PluginHttpRoute,
	type PluginJobContext,
	type ProviderMetadataResult,
	type ProviderSearchResult,
	readStored,
	route,
	type Static,
	type SubtitleProvider,
	t,
	updateStored,
} from "@reelvault/sdk/plugin";

import { config, type PluginProbeConfig } from "./config";

const EVENT_NAMES = [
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
] as const satisfies readonly PluginEventName[];

const STORAGE_KEY = "probe.state";
const METADATA_PROVIDER_ID = "plugin-probe.metadata";
const SUBTITLE_PROVIDER_ID = "plugin-probe.subtitles";
const ANALYZER_ID = "plugin-probe.analyzer";
const CHANNEL_ID = "plugin-probe.channel";
const ACCESS_POLICY_ID = "plugin-probe.access";
const AUTH_PROVIDER_ID = "plugin-probe.auth";
const PROBE_TITLE = "Plugin Probe Title";
const PROBE_EVENT = "plugin-probe.ping";
export const PROBE_ROOM_ID = "plugin-probe.room";
/** Fixture-only HMAC secret for the inbound webhook probe; never a real credential. */
export const PROBE_WEBHOOK_SECRET = "plugin-probe-fixture-secret";

const StoredState = t.Object({
	count: t.Number(),
	label: t.String(),
	updatedAt: t.String(),
});

export type ProbeState = Static<typeof StoredState>;

interface ProbeJobData {
	message: string;
}

interface ProbeRegistrations {
	routes: string[];
	providers: string[];
	subtitleProviders: string[];
	analyzers: string[];
	jobs: string[];
	accessPolicies: string[];
	notificationChannels: string[];
	authProviders: string[];
	operations: string[];
	rooms: string[];
	webhook: boolean;
	playback: boolean;
	mediaWrite: boolean;
	metadataWrite: boolean;
}

const registrations: ProbeRegistrations = {
	routes: [],
	providers: [],
	subtitleProviders: [],
	analyzers: [],
	jobs: [],
	accessPolicies: [],
	notificationChannels: [],
	authProviders: [],
	operations: [],
	rooms: [],
	webhook: false,
	playback: false,
	mediaWrite: false,
	metadataWrite: false,
};

let setupHost: PluginHost<PluginProbeConfig> | undefined;

function resetRegistrations(): void {
	registrations.routes = [];
	registrations.providers = [];
	registrations.subtitleProviders = [];
	registrations.analyzers = [];
	registrations.jobs = [];
	registrations.accessPolicies = [];
	registrations.notificationChannels = [];
	registrations.authProviders = [];
	registrations.operations = [];
	registrations.rooms = [];
	registrations.webhook = false;
	registrations.playback = false;
	registrations.mediaWrite = false;
	registrations.metadataWrite = false;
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
		label: setupHost?.config.label ?? "plugin-probe",
		verbose: setupHost?.config.verbose ?? false,
		events: EVENT_NAMES.length,
		routes: [...registrations.routes],
		providers: [...registrations.providers],
		subtitleProviders: [...registrations.subtitleProviders],
		analyzers: [...registrations.analyzers],
		jobs: [...registrations.jobs],
		accessPolicies: [...registrations.accessPolicies],
		notificationChannels: [...registrations.notificationChannels],
		authProviders: [...registrations.authProviders],
		operations: [...registrations.operations],
		rooms: [...registrations.rooms],
		webhook: registrations.webhook,
		optional: {
			playback: registrations.playback,
			mediaWrite: registrations.mediaWrite,
			metadataWrite: registrations.metadataWrite,
		},
	};
}

/** Pure transition used by POST /storage so the increment can be tested without a host. */
export function nextProbeState(current: ProbeState | undefined, label: string, updatedAt: string): ProbeState {
	return { count: (current?.count ?? 0) + 1, label, updatedAt };
}

function metadataProvider(): MetadataProvider {
	return {
		id: METADATA_PROVIDER_ID,
		name: "Plugin Probe Metadata",
		version: "1.0.0",
		supportedTypes: ["movie", "tv_show"],
		initialize: (context) => {
			context.logger.info("Plugin Probe metadata provider initialized");
		},
		search: (type, query) =>
			Promise.resolve<ProviderSearchResult[]>([
				{
					externalId: `plugin-probe:${type}:${query}`,
					title: PROBE_TITLE,
					releaseDate: "1970-01-01",
				},
			]),
		getDetails: (_type, externalId) =>
			Promise.resolve<ProviderMetadataResult>({
				externalId,
				title: PROBE_TITLE,
				releaseDate: "1970-01-01",
			}),
		getSeasonDetails: () => Promise.resolve(null),
		getEpisodeDetails: () => Promise.resolve(null),
	};
}

function subtitleProvider(): SubtitleProvider {
	const subtitleId = "plugin-probe-srt-en";
	const srt = "1\n00:00:00,000 --> 00:00:02,000\nPlugin Probe\n\n";

	return {
		id: SUBTITLE_PROVIDER_ID,
		name: "Plugin Probe Subtitles",
		version: "1.0.0",
		initialize: (context) => {
			context.logger.info("Plugin Probe subtitle provider initialized");
		},
		search: () => Promise.resolve([{ id: subtitleId, language: "en", label: "Plugin Probe subtitle", format: "srt" }]),
		download: (id) => {
			if (id !== subtitleId) return Promise.resolve(null);

			return Promise.resolve({
				id,
				language: "en",
				label: "Plugin Probe subtitle",
				format: "srt",
				content: new TextEncoder().encode(srt),
			});
		},
	};
}

export default definePlugin(config, {
	async setup(host) {
		setupHost = host;
		resetRegistrations();
		log("info", "setup started", { label: host.config.label, verbose: host.config.verbose });

		for (const eventName of EVENT_NAMES) {
			host.events.on(eventName, (payload) => {
				log("debug", "Plugin Probe event", {
					event: eventName,
					payload: host.config.verbose ? payload : { eventId: payload.eventId, correlationId: payload.correlationId },
				});
			});
		}

		const addRoute = async (definition: PluginHttpRoute): Promise<void> => {
			await host.routes.register(definition);
			registrations.routes.push(`${definition.method} ${definition.path}`);
		};

		await addRoute(
			route({
				method: "GET",
				path: "/status",
				access: "user",
				handler: () => ok(summary()),
			}),
		);

		await addRoute(
			route({
				method: "POST",
				path: "/echo",
				access: "user",
				body: t.Unknown(),
				handler: ({ body, user }) => {
					log("debug", "POST /echo", { userId: user.id });
					return ok(body);
				},
			}),
		);

		await addRoute(
			route({
				method: "GET",
				path: "/storage",
				access: "user",
				handler: async () => {
					const state = await readStored(host.storage, STORAGE_KEY, StoredState);

					return ok(state ?? { count: 0, label: host.config.label, updatedAt: "" });
				},
			}),
		);

		await addRoute(
			route({
				method: "POST",
				path: "/storage",
				access: "user",
				body: t.Object({ label: t.Optional(t.String()) }),
				handler: async ({ body }) => {
					const state = await updateStored(host.storage, STORAGE_KEY, StoredState, (current) =>
						nextProbeState(current, body.label ?? host.config.label, new Date().toISOString()),
					);

					return ok(state);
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
					log("debug", "POST /notify", { userId: user.id, profileId: user.profileId });
					await host.notifications.create({
						userId: user.id,
						profileId: user.profileId,
						type: "plugin-probe.test",
						title: "Plugin Probe notification",
						message: body.message ?? "Sent by the Plugin Probe fixture.",
						data: { source: "plugin-probe" },
					});

					return ok({ created: true, userId: user.id });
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
					if (endSeconds < startSeconds) return fail(400, "plugin-probe.invalid_marker", { startSeconds, endSeconds });

					const markers = await host.markers.set(body.mediaFileId, [
						{ type: "chapter", startSeconds, endSeconds, label: "Plugin Probe", source: "plugin" },
					]);

					return ok({ mediaFileId: body.mediaFileId, markers });
				},
			}),
		);

		await addRoute(
			route({
				method: "POST",
				path: "/realtime",
				access: "user",
				body: t.Object({ message: t.Optional(t.String()), broadcast: t.Optional(t.Boolean()) }),
				handler: ({ body, user }) => {
					const payload = { source: "plugin-probe", message: body.message ?? "probe ping", at: new Date().toISOString() };
					host.realtime.sendToUser(user.id, PROBE_EVENT, payload);
					if (user.profileId) host.realtime.sendToProfile(user.profileId, PROBE_EVENT, payload);
					if (body.broadcast === true) host.realtime.broadcast(PROBE_EVENT, payload);
					log("debug", "POST /realtime", { userId: user.id, profileId: user.profileId, broadcast: body.broadcast === true });

					return ok({ sentToUser: user.id, sentToProfile: user.profileId ?? null, broadcast: body.broadcast === true });
				},
			}),
		);

		const probeRoom = () =>
			host.realtime.rooms.get(PROBE_ROOM_ID) ?? host.realtime.rooms.open(PROBE_ROOM_ID, { maxMembers: 8, metadata: { probe: true } });

		await addRoute(
			route({
				method: "POST",
				path: "/room",
				access: "user",
				body: t.Object({ message: t.Optional(t.String()) }),
				handler: ({ body, user }) => {
					const room = probeRoom();
					if (!registrations.rooms.includes(room.id)) registrations.rooms.push(room.id);
					room.addMember({ userId: user.id, ...(user.profileId ? { profileId: user.profileId } : {}) });
					const message = body.message ?? "probe presence";
					room.send("presence.ping", { userId: user.id, message });
					log("debug", "POST /room", { userId: user.id, roomId: room.id });

					return ok({ roomId: room.id, members: room.members() });
				},
			}),
		);

		await addRoute(
			route({
				method: "GET",
				path: "/room",
				access: "user",
				handler: () => {
					const room = host.realtime.rooms.get(PROBE_ROOM_ID);
					return ok({ rooms: host.realtime.rooms.list().map((entry) => entry.id), members: room?.members() ?? [] });
				},
			}),
		);

		await addRoute(
			route({
				method: "POST",
				path: "/room/leave",
				access: "user",
				handler: ({ user }) => {
					const room = host.realtime.rooms.get(PROBE_ROOM_ID);
					room?.removeMember(user.id);
					log("debug", "POST /room/leave", { userId: user.id, roomId: PROBE_ROOM_ID });

					return ok({ roomId: PROBE_ROOM_ID, members: room?.members() ?? [] });
				},
			}),
		);

		const webhookVerifier = createWebhookVerifier({ secret: PROBE_WEBHOOK_SECRET });
		registrations.webhook = true;
		await addRoute(
			route({
				method: "POST",
				path: "/webhook",
				access: "public",
				handler: async ({ headers, rawBody, body }) => {
					let raw = rawBody;
					if (!raw) {
						let text = "";
						if (typeof body === "string") text = body;
						else if (body !== undefined) text = JSON.stringify(body);
						raw = new TextEncoder().encode(text);
					}
					const result = await webhookVerifier.verify({ headers, body: raw });
					if (!result.ok) {
						log("warn", "POST /webhook rejected", { code: result.code });
						return fail(401, "unauthorized", { reason: result.code });
					}
					log("info", "POST /webhook verified", { timestamp: result.timestamp });

					return ok({ verified: true, timestamp: result.timestamp });
				},
			}),
		);

		const probeJob = await host.jobs.register<ProbeJobData>({
			title: "Plugin Probe job",
			description: "Logs a harmless probe payload when enqueued by POST /job.",
			options: { attempts: 1, removeOnComplete: true },
			handler: (job: PluginJobContext<ProbeJobData>) => {
				log("info", "Probe job executed", { taskId: job.taskId, message: job.data.message });

				return { handled: true, message: job.data.message };
			},
		});
		registrations.jobs.push(probeJob.id);

		await addRoute(
			route({
				method: "POST",
				path: "/job",
				access: "user",
				body: t.Object({ message: t.Optional(t.String()) }),
				handler: async ({ body }) => {
					const handle = await probeJob.enqueue({ message: body.message ?? "probe" }, { dedupeKey: probeJob.name });
					log("debug", "POST /job", { jobId: handle.id });

					return ok(handle);
				},
			}),
		);

		const scheduledJob = await host.jobs.register({
			title: "Plugin Probe scheduled tick",
			description: "Logs a scheduled Plugin Probe tick once an hour.",
			triggers: [{ type: "interval", intervalMinutes: 60 }],
			handler: (job: PluginJobContext) => {
				log("info", "Scheduled probe tick", { taskId: job.taskId });
				return "plugin-probe.task tick";
			},
		});
		registrations.jobs.push(scheduledJob.id);

		await host.providers.register(metadataProvider());
		registrations.providers.push(METADATA_PROVIDER_ID);

		await host.subtitles.register(subtitleProvider());
		registrations.subtitleProviders.push(SUBTITLE_PROVIDER_ID);

		await host.media.registerAnalyzer({
			id: ANALYZER_ID,
			name: "Plugin Probe Analyzer",
			version: "1.0.0",
			analyze: () => ({ source: "plugin-probe" }),
		});
		registrations.analyzers.push(ANALYZER_ID);

		host.notificationChannels.register({
			id: CHANNEL_ID,
			deliver: (notification) => {
				log("info", "Notification channel delivery", {
					id: notification.id,
					userId: notification.userId,
					type: notification.type,
				});
				return Promise.resolve();
			},
		});
		registrations.notificationChannels.push(CHANNEL_ID);

		host.access.register({
			id: ACCESS_POLICY_ID,
			beforeAccess: (context) => {
				log("debug", "Access policy consulted (abstaining)", {
					userId: context.userId,
					resource: context.resource,
					mediaFileId: context.mediaFileId,
				});
				return;
			},
		});
		registrations.accessPolicies.push(ACCESS_POLICY_ID);

		if (host.playback) {
			host.playback.authorize = (context) => {
				log("info", "Playback authorization allowed", { sessionId: context.sessionId, mediaFileId: context.mediaFileId });
				return Promise.resolve({ allowed: true });
			};
			registrations.playback = true;
		} else {
			log("warn", "host.playback is unavailable; no authorization hook installed");
		}

		if (host.authProviders) {
			await host.authProviders.register({
				id: AUTH_PROVIDER_ID,
				displayName: "Plugin Probe (no authentication)",
				authenticate: (_input) => {
					log("info", "Auth provider consulted (returning null)");
					return Promise.resolve(null);
				},
			});
			registrations.authProviders.push(AUTH_PROVIDER_ID);
		} else {
			log("warn", "host.authProviders is unavailable; no auth provider registered");
		}

		registrations.mediaWrite = host.mediaWrite !== undefined;
		registrations.metadataWrite = host.metadataWrite !== undefined;
		log("info", "Optional write namespaces checked", {
			mediaWrite: registrations.mediaWrite,
			metadataWrite: registrations.metadataWrite,
			used: false,
		});

		// Pass-through probe of the typed operations surface: observe and abstain,
		// so registering these hooks never changes a search on a dev server.
		host.operations.before("search.query", (input) => {
			log("debug", "Operation before search.query (abstaining)", { q: input.q });
			return;
		});
		registrations.operations.push("before search.query");

		host.operations.around("search.query", async (_input, next) => {
			log("debug", "Operation around search.query (calling next)");
			return await next();
		});
		registrations.operations.push("around search.query");

		host.operations.after("search.query", (_input, output) => {
			log("debug", "Operation after search.query (abstaining)", { resultCount: output.data.length });
			return;
		});
		registrations.operations.push("after search.query");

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
