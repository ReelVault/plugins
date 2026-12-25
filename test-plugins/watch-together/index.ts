import {
	definePlugin,
	ok,
	type PluginHost,
	type PluginHttpResponse,
	type PluginHttpUser,
	readStored,
	route,
	type Static,
	t,
	type TSchema,
	updateStored,
} from "@reelvault/sdk/plugin";

import { config, DEFAULTS, type WatchTogetherConfig } from "./config";
import { clampPosition } from "./src/sync";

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

const PLUGIN_ID = "org.reelvault.test.watch-together";
const ROOM_PREFIX = "wt.room.";
const INVITE_PREFIX = "wt.invite.";
const INDEX_KEY = "wt.index";
const MAX_ROOMS = 64;
const MAX_CHAT = 50;
const MAX_INVITES_PER_ROOM = 12;
const CHAT_INTERVAL_MS = 1000;
const MAX_CHAT_LENGTH = 500;
const ROOM_ID_PATTERN = /^[a-z0-9]{8,24}$/;
const TOKEN_PATTERN = /^[a-z0-9]{12,32}$/;

const RoomMemberSchema = t.Object({
	userId: t.String({ minLength: 1 }),
	joinedAt: t.String(),
	lastChatAt: t.Number({ minimum: 0 }),
});

const ChatMessageSchema = t.Object({
	id: t.String(),
	userId: t.String(),
	text: t.String(),
	at: t.String(),
});

export const RoomStateSchema = t.Object({
	roomId: t.String({ minLength: 1 }),
	hostUserId: t.String({ minLength: 1 }),
	mediaFileId: t.String(),
	position: t.Number({ minimum: 0 }),
	playing: t.Boolean(),
	rate: t.Number({ minimum: 0 }),
	updatedAt: t.String(),
	members: t.Array(RoomMemberSchema),
	ready: t.Record(t.String(), t.Boolean()),
	chat: t.Array(ChatMessageSchema),
});

const IndexSchema = t.Object({ roomIds: t.Array(t.String()) });

const InviteSchema = t.Object({
	roomId: t.String(),
	token: t.String(),
	createdAt: t.String(),
	expiresAt: t.String(),
});

type RoomState = Static<typeof RoomStateSchema>;
type TypeHost = PluginHost<WatchTogetherConfig>;

interface Settings {
	maxMembers: number;
	allowChat: boolean;
	requireReady: boolean;
	driftToleranceSeconds: number;
	inviteTtlMinutes: number;
}

const RoomSummarySchema = t.Object({
	roomId: t.String(),
	hostUserId: t.String(),
	mediaFileId: t.String(),
	position: t.Number(),
	playing: t.Boolean(),
	rate: t.Number(),
	updatedAt: t.String(),
	memberCount: t.Integer({ minimum: 0 }),
	readyCount: t.Integer({ minimum: 0 }),
	tolerance: t.Number({ minimum: 0 }),
	allowChat: t.Boolean(),
	requireReady: t.Boolean(),
});

const RoomViewSchema = t.Object({
	...RoomSummarySchema.properties,
	members: t.Array(t.Object({ userId: t.String(), joinedAt: t.String(), online: t.Boolean() })),
	ready: t.Record(t.String(), t.Boolean()),
	chat: t.Array(ChatMessageSchema),
});

const ActionSchema = t.Object({
	roomId: t.String(),
	closed: t.Optional(t.Boolean()),
	hostUserId: t.Optional(t.String()),
});

const ErrorResponseSchema = t.Object({
	statusCode: t.Integer(),
	code: t.String(),
	params: t.Optional(t.Unknown()),
});

/** Route response schemas must also admit `failWithCode(...)` responses. */
function withErrors(schema: TSchema): TSchema {
	return t.Union([schema, ErrorResponseSchema]);
}

function boundedNumber(value: unknown, fallback: number, min: number, max: number, integer = false): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	const bounded = Math.max(min, Math.min(max, value));

	return integer ? Math.round(bounded) : bounded;
}

function settings(host: TypeHost): Settings {
	const current = host.config;

	return {
		maxMembers: boundedNumber(current.maxMembers, DEFAULTS.maxMembers, 2, 64, true),
		allowChat: typeof current.allowChat === "boolean" ? current.allowChat : DEFAULTS.allowChat,
		requireReady: typeof current.requireReady === "boolean" ? current.requireReady : DEFAULTS.requireReady,
		driftToleranceSeconds: boundedNumber(current.driftToleranceSeconds, DEFAULTS.driftToleranceSeconds, 0, 30),
		inviteTtlMinutes: boundedNumber(current.inviteTtlMinutes, DEFAULTS.inviteTtlMinutes, 1, 1440),
	};
}

function roomKey(roomId: string): string {
	return `${ROOM_PREFIX}${roomId}`;
}

function invitePrefix(roomId: string): string {
	return `${INVITE_PREFIX}${roomId}.`;
}

function normalizeRoomId(value: string): string {
	return value.trim().toLowerCase();
}

function randomToken(length: number): string {
	return crypto.randomUUID().replaceAll("-", "").slice(0, length);
}

function isMember(state: RoomState, userId: string): boolean {
	return state.members.some((member) => member.userId === userId);
}

function allReady(state: RoomState): boolean {
	return state.members.length > 0 && state.members.every((member) => state.ready[member.userId] === true);
}

function summary(state: RoomState, current: Settings) {
	return {
		roomId: state.roomId,
		hostUserId: state.hostUserId,
		mediaFileId: state.mediaFileId,
		position: state.position,
		playing: state.playing,
		rate: state.rate,
		updatedAt: state.updatedAt,
		memberCount: state.members.length,
		readyCount: state.members.filter((member) => state.ready[member.userId] === true).length,
		tolerance: current.driftToleranceSeconds,
		allowChat: current.allowChat,
		requireReady: current.requireReady,
	};
}

function sendState(host: TypeHost, state: RoomState, current: Settings): void {
	host.realtime.rooms.get(state.roomId)?.send("state", summary(state, current));
}

function sendMember(host: TypeHost, state: RoomState, action: string, userId: string): void {
	host.realtime.rooms.get(state.roomId)?.send("member", {
		roomId: state.roomId,
		action,
		userId,
		hostUserId: state.hostUserId,
		members: state.members.map((member) => member.userId),
	});
}

async function saveRoom(host: TypeHost, state: RoomState): Promise<void> {
	await host.storage.set(roomKey(state.roomId), state);
}

async function addToIndex(host: TypeHost, roomId: string): Promise<void> {
	await updateStored(host.storage, INDEX_KEY, IndexSchema, (current) => ({
		roomIds: [...new Set([...(current?.roomIds ?? []), roomId])].slice(-MAX_ROOMS),
	}));
}

async function closeRoomById(host: TypeHost, roomId: string, reason: string): Promise<void> {
	const room = host.realtime.rooms.get(roomId);
	if (room !== undefined) {
		room.send("closed", { roomId, reason });
		room.close(reason);
	}
	await host.storage.delete(roomKey(roomId));
	for (const key of await host.storage.list(invitePrefix(roomId))) await host.storage.delete(key);
	await updateStored(host.storage, INDEX_KEY, IndexSchema, (current) => ({
		roomIds: (current?.roomIds ?? []).filter((id) => id !== roomId),
	}));
}

async function pruneRooms(host: TypeHost, current: Settings, nowMs: number): Promise<void> {
	const index = await readStored(host.storage, INDEX_KEY, IndexSchema);
	const ttlMs = current.inviteTtlMinutes * 60_000;
	for (const roomId of index?.roomIds ?? []) {
		const state = await readStored(host.storage, roomKey(roomId), RoomStateSchema);
		const updatedAtMs = Date.parse(state?.updatedAt ?? "");

		if (state !== undefined && Number.isFinite(updatedAtMs) && nowMs - updatedAtMs <= ttlMs) continue;
		await closeRoomById(host, roomId, "expired");
	}
}

async function loadRoom(host: TypeHost, rawId: string, current: Settings): Promise<RoomState | undefined> {
	const roomId = normalizeRoomId(rawId);
	if (!ROOM_ID_PATTERN.test(roomId)) return undefined;
	await pruneRooms(host, current, Date.now());

	return readStored(host.storage, roomKey(roomId), RoomStateSchema);
}

function openRoom(host: TypeHost, state: RoomState, current: Settings) {
	const room =
		host.realtime.rooms.get(state.roomId) ??
		host.realtime.rooms.open(state.roomId, { maxMembers: current.maxMembers, metadata: { pluginId: PLUGIN_ID } });

	return room;
}

async function createRoom(
	host: TypeHost,
	user: PluginHttpUser,
	body: { mediaFileId?: string | undefined; position?: number | undefined; playing?: boolean | undefined; rate?: number | undefined },
	current: Settings,
): Promise<PluginHttpResponse> {
	if (body.mediaFileId === undefined || body.mediaFileId.length === 0) return failWithCode(400, "media_file_id_required");
	await pruneRooms(host, current, Date.now());
	const index = await readStored(host.storage, INDEX_KEY, IndexSchema);
	if ((index?.roomIds.length ?? 0) >= MAX_ROOMS) return failWithCode(503, "room_limit_reached");

	const now = new Date().toISOString();
	const state: RoomState = {
		roomId: randomToken(16),
		hostUserId: user.id,
		mediaFileId: body.mediaFileId,
		position: clampPosition(body.position ?? 0),
		playing: body.playing ?? false,
		rate: boundedNumber(body.rate, 1, 0.25, 8),
		updatedAt: now,
		members: [{ userId: user.id, joinedAt: now, lastChatAt: 0 }],
		ready: {},
		chat: [],
	};
	openRoom(host, state, current).addMember({ userId: user.id, ...(user.profileId === undefined ? {} : { profileId: user.profileId }) });
	await saveRoom(host, state);
	await addToIndex(host, state.roomId);
	sendMember(host, state, "create", user.id);
	sendState(host, state, current);

	return { status: 201, body: { ...summary(state, current), joined: true } };
}

async function joinRoom(
	host: TypeHost,
	state: RoomState,
	user: PluginHttpUser,
	current: Settings,
	inviteToken?: string,
): Promise<PluginHttpResponse> {
	if (inviteToken !== undefined) {
		if (!TOKEN_PATTERN.test(inviteToken)) return failWithCode(400, "invalid_invite_token");
		const invite = await readStored(host.storage, `${invitePrefix(state.roomId)}${inviteToken}`, InviteSchema);
		if (invite === undefined || Date.now() > Date.parse(invite.expiresAt)) return failWithCode(410, "invite_expired");
	}
	if (isMember(state, user.id)) return { status: 200, body: { ...summary(state, current), joined: false } };
	if (state.members.length >= current.maxMembers) return failWithCode(409, "room_full");

	const now = new Date().toISOString();
	openRoom(host, state, current).addMember({ userId: user.id, ...(user.profileId === undefined ? {} : { profileId: user.profileId }) });
	state.members.push({ userId: user.id, joinedAt: now, lastChatAt: 0 });
	state.ready[user.id] = false;
	state.updatedAt = now;
	await saveRoom(host, state);
	sendMember(host, state, "join", user.id);
	sendState(host, state, current);

	return { status: 200, body: { ...summary(state, current), joined: true } };
}

async function leaveRoom(host: TypeHost, state: RoomState, user: PluginHttpUser, current: Settings): Promise<PluginHttpResponse> {
	if (!isMember(state, user.id)) return failWithCode(403, "not_a_member");

	host.realtime.rooms.get(state.roomId)?.removeMember(user.id);
	state.members = state.members.filter((member) => member.userId !== user.id);
	state.ready = Object.fromEntries(Object.entries(state.ready).filter(([id]) => id !== user.id));
	state.updatedAt = new Date().toISOString();
	sendMember(host, state, "leave", user.id);

	if (state.members.length === 0) {
		await closeRoomById(host, state.roomId, "empty");
		return { status: 200, body: { roomId: state.roomId, closed: true } };
	}

	if (state.hostUserId === user.id) {
		const successor = state.members[0];
		if (successor === undefined) return failWithCode(500, "room_state_invalid");
		state.hostUserId = successor.userId;
		await saveRoom(host, state);
		sendMember(host, state, "promote", successor.userId);
		sendState(host, state, current);

		return { status: 200, body: { roomId: state.roomId, hostUserId: successor.userId, closed: false } };
	}

	await saveRoom(host, state);
	sendState(host, state, current);

	return { status: 200, body: { roomId: state.roomId, closed: false } };
}

export default definePlugin(config, {
	async setup(host) {
		await host.routes.register(
			route({
				method: "GET",
				path: "/rooms",
				access: "user",
				response: t.Object({ rooms: t.Array(RoomSummarySchema) }),
				handler: async () => {
					const current = settings(host);
					await pruneRooms(host, current, Date.now());
					const index = await readStored(host.storage, INDEX_KEY, IndexSchema);
					const rooms: Array<Static<typeof RoomSummarySchema>> = [];
					for (const roomId of (index?.roomIds ?? []).slice(-20)) {
						const state = await readStored(host.storage, roomKey(roomId), RoomStateSchema);
						if (state !== undefined) rooms.push(summary(state, current));
					}

					return ok({ rooms });
				},
			}),
		);

		await host.routes.register(
			route({
				method: "POST",
				path: "/rooms",
				access: "user",
				body: t.Object({
					roomId: t.Optional(t.String({ minLength: 1, maxLength: 64 })),
					mediaFileId: t.Optional(t.String({ minLength: 1, maxLength: 256 })),
					position: t.Optional(t.Number({ minimum: 0 })),
					playing: t.Optional(t.Boolean()),
					rate: t.Optional(t.Number({ minimum: 0.25, maximum: 8 })),
					inviteToken: t.Optional(t.String({ minLength: 1, maxLength: 64 })),
				}),
				handler: async ({ body, user }) => {
					const current = settings(host);
					if (body.roomId === undefined) return createRoom(host, user, body, current);
					const state = await loadRoom(host, body.roomId, current);
					if (state === undefined) return failWithCode(404, "room_not_found");

					return joinRoom(host, state, user, current, body.inviteToken);
				},
			}),
		);

		await host.routes.register(
			route({
				method: "POST",
				path: "/rooms/:id/join",
				access: "user",
				params: t.Object({ id: t.String({ minLength: 1 }) }),
				body: t.Object({ inviteToken: t.Optional(t.String({ minLength: 1, maxLength: 64 })) }),
				handler: async ({ params, body, user }) => {
					const current = settings(host);
					const state = await loadRoom(host, params.id, current);
					if (state === undefined) return failWithCode(404, "room_not_found");

					return joinRoom(host, state, user, current, body.inviteToken);
				},
			}),
		);

		await host.routes.register(
			route({
				method: "POST",
				path: "/rooms/:id/leave",
				access: "user",
				params: t.Object({ id: t.String({ minLength: 1 }) }),
				response: withErrors(ActionSchema),
				handler: async ({ params, user }) => {
					const current = settings(host);
					const state = await loadRoom(host, params.id, current);
					if (state === undefined) return failWithCode(404, "room_not_found");

					return leaveRoom(host, state, user, current);
				},
			}),
		);

		await host.routes.register(
			route({
				method: "GET",
				path: "/rooms/:id",
				access: "user",
				params: t.Object({ id: t.String({ minLength: 1 }) }),
				response: withErrors(RoomViewSchema),
				handler: async ({ params }) => {
					const current = settings(host);
					const state = await loadRoom(host, params.id, current);
					if (state === undefined) return failWithCode(404, "room_not_found");
					const room = host.realtime.rooms.get(state.roomId);

					return ok({
						...summary(state, current),
						members: state.members.map((member) => ({
							userId: member.userId,
							joinedAt: member.joinedAt,
							online: room?.members().find((live) => live.userId === member.userId)?.online ?? false,
						})),
						ready: state.ready,
						chat: state.chat,
					});
				},
			}),
		);

		await host.routes.register(
			route({
				method: "POST",
				path: "/rooms/:id/state",
				access: "user",
				params: t.Object({ id: t.String({ minLength: 1 }) }),
				body: t.Object({
					position: t.Number({ minimum: 0 }),
					playing: t.Optional(t.Boolean()),
					rate: t.Optional(t.Number({ minimum: 0.25, maximum: 8 })),
				}),
				handler: async ({ params, body, user }) => {
					const current = settings(host);
					const state = await loadRoom(host, params.id, current);
					if (state === undefined) return failWithCode(404, "room_not_found");
					if (state.hostUserId !== user.id) return failWithCode(403, "host_only");

					state.position = clampPosition(body.position);
					state.playing = body.playing ?? state.playing;
					state.rate = boundedNumber(body.rate, state.rate, 0.25, 8);
					state.updatedAt = new Date().toISOString();
					await saveRoom(host, state);
					sendState(host, state, current);

					return ok(summary(state, current));
				},
			}),
		);

		await host.routes.register(
			route({
				method: "POST",
				path: "/rooms/:id/ready",
				access: "user",
				params: t.Object({ id: t.String({ minLength: 1 }) }),
				body: t.Object({ ready: t.Boolean() }),
				handler: async ({ params, body, user }) => {
					const current = settings(host);
					const state = await loadRoom(host, params.id, current);
					if (state === undefined) return failWithCode(404, "room_not_found");
					if (!isMember(state, user.id)) return failWithCode(403, "not_a_member");

					state.ready[user.id] = body.ready;
					await saveRoom(host, state);
					host.realtime.rooms.get(state.roomId)?.send("ready", {
						roomId: state.roomId,
						userId: user.id,
						ready: body.ready,
						allReady: allReady(state),
					});

					return ok({ roomId: state.roomId, userId: user.id, ready: body.ready, allReady: allReady(state) });
				},
			}),
		);

		await host.routes.register(
			route({
				method: "POST",
				path: "/rooms/:id/chat",
				access: "user",
				params: t.Object({ id: t.String({ minLength: 1 }) }),
				body: t.Object({ text: t.String({ minLength: 1, maxLength: MAX_CHAT_LENGTH }) }),
				response: withErrors(t.Object({ roomId: t.String(), message: ChatMessageSchema })),
				handler: async ({ params, body, user }) => {
					const current = settings(host);
					const state = await loadRoom(host, params.id, current);
					if (state === undefined) return failWithCode(404, "room_not_found");
					if (!current.allowChat) return failWithCode(403, "chat_disabled");
					const member = state.members.find((candidate) => candidate.userId === user.id);
					if (member === undefined) return failWithCode(403, "not_a_member");
					const nowMs = Date.now();
					if (nowMs - member.lastChatAt < CHAT_INTERVAL_MS) return failWithCode(429, "chat_rate_limited");

					const message = { id: randomToken(12), userId: user.id, text: body.text, at: new Date(nowMs).toISOString() };
					member.lastChatAt = nowMs;
					state.chat = [...state.chat, message].slice(-MAX_CHAT);
					state.updatedAt = message.at;
					await saveRoom(host, state);
					host.realtime.rooms.get(state.roomId)?.send("chat", { roomId: state.roomId, message });

					return ok({ roomId: state.roomId, message });
				},
			}),
		);

		await host.routes.register(
			route({
				method: "POST",
				path: "/rooms/:id/transfer",
				access: "user",
				params: t.Object({ id: t.String({ minLength: 1 }) }),
				body: t.Object({ toUserId: t.String({ minLength: 1, maxLength: 256 }) }),
				response: withErrors(ActionSchema),
				handler: async ({ params, body, user }) => {
					const current = settings(host);
					const state = await loadRoom(host, params.id, current);
					if (state === undefined) return failWithCode(404, "room_not_found");
					if (state.hostUserId !== user.id) return failWithCode(403, "host_only");
					if (!isMember(state, body.toUserId)) return failWithCode(404, "member_not_found");

					state.hostUserId = body.toUserId;
					state.updatedAt = new Date().toISOString();
					await saveRoom(host, state);
					sendMember(host, state, "transfer", body.toUserId);
					sendState(host, state, current);

					return ok({ roomId: state.roomId, hostUserId: state.hostUserId, closed: false });
				},
			}),
		);

		await host.routes.register(
			route({
				method: "GET",
				path: "/rooms/:id/invite",
				access: "user",
				params: t.Object({ id: t.String({ minLength: 1 }) }),
				query: t.Object({ notifyUserId: t.Optional(t.String({ minLength: 1, maxLength: 256 })) }),
				response: withErrors(
					t.Object({
						roomId: t.String(),
						token: t.String(),
						link: t.String(),
						expiresAt: t.String(),
						notified: t.Boolean(),
					}),
				),
				handler: async ({ params, query, user }) => {
					const current = settings(host);
					const state = await loadRoom(host, params.id, current);
					if (state === undefined) return failWithCode(404, "room_not_found");
					if (!isMember(state, user.id)) return failWithCode(403, "not_a_member");

					const nowMs = Date.now();
					const existing = (await host.storage.list(invitePrefix(state.roomId))).filter((key) => {
						const stored = key.slice(invitePrefix(state.roomId).length);
						return TOKEN_PATTERN.test(stored);
					});
					for (const key of existing) {
						const invite = await readStored(host.storage, key, InviteSchema);
						if (invite === undefined || nowMs > Date.parse(invite.expiresAt)) await host.storage.delete(key);
					}
					const keys = await host.storage.list(invitePrefix(state.roomId));
					for (const key of keys.slice(0, Math.max(0, keys.length - MAX_INVITES_PER_ROOM + 1))) await host.storage.delete(key);

					const token = randomToken(24);
					const expiresAt = new Date(nowMs + current.inviteTtlMinutes * 60_000).toISOString();
					await host.storage.set(`${invitePrefix(state.roomId)}${token}`, {
						roomId: state.roomId,
						token,
						createdAt: new Date(nowMs).toISOString(),
						expiresAt,
					});
					const link = `/plugins/${PLUGIN_ID}/page/rooms?roomId=${state.roomId}&invite=${token}`;
					let notified = false;
					if (query.notifyUserId !== undefined) {
						await host.notifications.create({
							userId: query.notifyUserId,
							type: "watch_together_invite",
							title: "Watch Together invite",
							message: `Join room ${state.roomId} to watch together.`,
							link,
							data: { roomId: state.roomId, token },
						});
						notified = true;
					}

					return ok({ roomId: state.roomId, token, link, expiresAt, notified });
				},
			}),
		);

		host.events.on("plugin.disabled", async () => {
			const index = await readStored(host.storage, INDEX_KEY, IndexSchema);
			for (const roomId of index?.roomIds ?? []) await closeRoomById(host, roomId, "plugin_disabled");
		});
	},
});
