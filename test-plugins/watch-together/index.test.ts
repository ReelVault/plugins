import { describe, expect, test } from "bun:test";

import type { ReelVaultPlugin } from "@reelvault/sdk/plugin";
import { readStored } from "@reelvault/sdk/plugin";
import { createPluginTestHost, type PluginRoomCapture } from "@reelvault/sdk/testing";

import type { WatchTogetherConfig } from "./config";
import plugin, { RoomStateSchema } from "./index";

const CAPABILITIES = ["realtimeRooms", "httpRoute", "storage", "notification", "eventHandler"] as const;
const PLUGIN_ID = "org.reelvault.test.watch-together";
const HOST_USER = { id: "host-1", role: "user" };
const GUEST_USER = { id: "guest-1", role: "user" };
const OUTSIDER_USER = { id: "outsider-1", role: "user" };
const ROOM_ID_PATTERN = /^[a-z0-9]{16}$/;
const underTest: ReelVaultPlugin = plugin;
type Host = ReturnType<typeof createPluginTestHost>;
type HostConfig = Partial<WatchTogetherConfig>;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function setup(config: HostConfig = {}): Promise<Host> {
	const host = createPluginTestHost({ capabilities: { declared: CAPABILITIES, granted: CAPABILITIES }, config });
	await underTest.setup(host);

	return host;
}

async function createRoom(host: Host): Promise<string> {
	const response = await host.callRoute("POST", "/rooms", { user: HOST_USER, body: { mediaFileId: "mf-1" } });
	expect(response.status).toBe(201);
	if (isRecord(response.body) && typeof response.body.roomId === "string") return response.body.roomId;
	throw new Error("create response did not contain a roomId");
}

function sendData(capture: PluginRoomCapture): Record<string, unknown> {
	if (isRecord(capture.payload) && isRecord(capture.payload.data)) return capture.payload.data;
	throw new Error("room send did not contain a data object");
}

function sendsOfType(host: Host, type: string): PluginRoomCapture[] {
	const captures = host.realtimeRoomSends;

	return captures.filter(
		(capture) => capture.type === "plugin:test-plugin:room" && isRecord(capture.payload) && capture.payload.type === type,
	);
}

function sendDataAt(host: Host, type: string, index = 0): Record<string, unknown> {
	const capture = sendsOfType(host, type)[index];
	if (capture === undefined) throw new Error(`missing ${type} room send`);

	return sendData(capture);
}

function memberActionData(host: Host, action: string): Record<string, unknown> {
	const capture = sendsOfType(host, "member").find((send) => sendData(send).action === action);
	if (capture === undefined) throw new Error(`missing ${action} member send`);

	return sendData(capture);
}

async function allowChatAgain(host: Host, roomId: string): Promise<void> {
	const key = `wt.room.${roomId}`;
	const state = await readStored(host.storage, key, RoomStateSchema);
	if (state === undefined) throw new Error("room state missing");
	state.members = state.members.map((member) => ({ ...member, lastChatAt: 0 }));
	await host.storage.set(key, state);
}

describe("watch-together plugin", () => {
	test("registers the declared user routes", async () => {
		const host = await setup();
		expect(host.registeredRoutes.map((registered) => `${registered.method} ${registered.path}`)).toEqual([
			"GET /rooms",
			"POST /rooms",
			"POST /rooms/:id/join",
			"POST /rooms/:id/leave",
			"GET /rooms/:id",
			"POST /rooms/:id/state",
			"POST /rooms/:id/ready",
			"POST /rooms/:id/chat",
			"POST /rooms/:id/transfer",
			"GET /rooms/:id/invite",
		]);
	});

	test("creates a room with bounded per-room storage and a wire-shaped state send", async () => {
		const host = await setup();
		const roomId = await createRoom(host);
		expect(roomId).toMatch(ROOM_ID_PATTERN);

		const roomKeys = await host.storage.list("wt.room.");
		const index = await host.storage.get("wt.index");
		expect(roomKeys).toEqual([`wt.room.${roomId}`]);
		expect(isRecord(index) && Array.isArray(index.roomIds) && index.roomIds).toContain(roomId);

		const state = await readStored(host.storage, `wt.room.${roomId}`, RoomStateSchema);
		expect(state).toMatchObject({ roomId, hostUserId: HOST_USER.id, mediaFileId: "mf-1", position: 0, playing: false, rate: 1 });
		expect(state?.members).toHaveLength(1);
		expect(state?.chat).toHaveLength(0);

		const stateSends = sendsOfType(host, "state");
		expect(stateSends).toHaveLength(1);
		expect(stateSends[0]?.type).toBe("plugin:test-plugin:room");
		expect(isRecord(stateSends[0]?.payload) && stateSends[0]?.payload.roomId).toBe(roomId);
		expect(sendDataAt(host, "state")).toMatchObject({ hostUserId: HOST_USER.id, tolerance: 0.5, memberCount: 1 });
		expect(stateSends[0]?.targets).toEqual([HOST_USER.id]);
	});

	test("joins by code, reports members and tracks ready state", async () => {
		const host = await setup();
		const roomId = await createRoom(host);
		const joined = await host.callRoute("POST", `/rooms/${roomId}/join`, { user: GUEST_USER, body: {} });
		expect(joined.status).toBe(200);

		const view = await host.callRoute("GET", `/rooms/${roomId}`, { user: GUEST_USER });
		expect(view.status).toBe(200);
		expect(view.body).toMatchObject({ roomId, memberCount: 2, requireReady: true, allowChat: true });
		if (!(isRecord(view.body) && Array.isArray(view.body.members))) throw new Error("bad room view");
		expect(view.body.members.map((member) => (isRecord(member) ? member.userId : null))).toEqual([HOST_USER.id, GUEST_USER.id]);

		const ready = await host.callRoute("POST", `/rooms/${roomId}/ready`, { user: GUEST_USER, body: { ready: true } });
		expect(ready.status).toBe(200);
		const readyData = sendDataAt(host, "ready");
		expect(readyData).toMatchObject({ roomId, userId: GUEST_USER.id, ready: true, allReady: false });
	});

	test("enforces host-only state and transfer, and member-only chat and ready", async () => {
		const host = await setup();
		const roomId = await createRoom(host);
		await host.callRoute("POST", `/rooms/${roomId}/join`, { user: GUEST_USER, body: {} });

		expect((await host.callRoute("POST", `/rooms/${roomId}/state`, { user: GUEST_USER, body: { position: 12 } })).status).toBe(403);
		expect((await host.callRoute("POST", `/rooms/${roomId}/transfer`, { user: GUEST_USER, body: { toUserId: HOST_USER.id } })).status).toBe(
			403,
		);
		expect((await host.callRoute("POST", `/rooms/${roomId}/chat`, { user: OUTSIDER_USER, body: { text: "hi" } })).status).toBe(403);
		expect((await host.callRoute("POST", `/rooms/${roomId}/ready`, { user: OUTSIDER_USER, body: { ready: true } })).status).toBe(403);

		const updated = await host.callRoute("POST", `/rooms/${roomId}/state`, {
			user: HOST_USER,
			body: { position: 12.5, playing: true, rate: 2 },
		});
		expect(updated.status).toBe(200);
		expect(sendDataAt(host, "state", sendsOfType(host, "state").length - 1)).toMatchObject({ position: 12.5, playing: true, rate: 2 });

		const transfer = await host.callRoute("POST", `/rooms/${roomId}/transfer`, { user: HOST_USER, body: { toUserId: GUEST_USER.id } });
		expect(transfer.status).toBe(200);
		const view = await host.callRoute("GET", `/rooms/${roomId}`, { user: GUEST_USER });
		expect(isRecord(view.body) && view.body.hostUserId).toBe(GUEST_USER.id);
	});

	test("rate-limits chat and keeps only the last 50 messages", async () => {
		const host = await setup();
		const roomId = await createRoom(host);
		await host.callRoute("POST", `/rooms/${roomId}/join`, { user: GUEST_USER, body: {} });

		expect((await host.callRoute("POST", `/rooms/${roomId}/chat`, { user: GUEST_USER, body: { text: "first" } })).status).toBe(200);
		const repeat = await host.callRoute("POST", `/rooms/${roomId}/chat`, { user: GUEST_USER, body: { text: "too fast" } });
		expect(repeat.status).toBe(429);

		for (let index = 0; index < 55; index += 1) {
			await allowChatAgain(host, roomId);
			const response = await host.callRoute("POST", `/rooms/${roomId}/chat`, { user: GUEST_USER, body: { text: `msg-${index}` } });
			expect(response.status).toBe(200);
		}

		const view = await host.callRoute("GET", `/rooms/${roomId}`, { user: GUEST_USER });
		if (!(isRecord(view.body) && Array.isArray(view.body.chat))) throw new Error("bad room view");
		expect(view.body.chat).toHaveLength(50);
		expect(isRecord(view.body.chat.at(-1)) && view.body.chat.at(-1)?.text).toBe("msg-54");

		const chatSends = sendsOfType(host, "chat");
		expect(chatSends.length).toBe(56);
		expect(isRecord(sendDataAt(host, "chat").message)).toBe(true);
	});

	test("creates an invite link, notifies the invitee and accepts a valid token", async () => {
		const host = await setup();
		const roomId = await createRoom(host);
		const invite = await host.callRoute("GET", `/rooms/${roomId}/invite`, { user: HOST_USER, query: { notifyUserId: GUEST_USER.id } });
		expect(invite.status).toBe(200);
		if (!isRecord(invite.body) || typeof invite.body.token !== "string" || typeof invite.body.link !== "string")
			throw new Error("bad invite");

		expect(host.createdNotifications).toHaveLength(1);
		expect(host.createdNotifications[0]).toMatchObject({ userId: GUEST_USER.id, type: "watch_together_invite" });
		expect(host.createdNotifications[0]?.link).toContain(invite.body.token);
		expect(invite.body.link).toContain(`${PLUGIN_ID}/page/rooms?roomId=${roomId}`);

		const bad = await host.callRoute("POST", "/rooms", { user: GUEST_USER, body: { roomId, inviteToken: "not-a-token" } });
		expect(bad.status).toBe(400);
		const joined = await host.callRoute("POST", "/rooms", { user: GUEST_USER, body: { roomId, inviteToken: invite.body.token } });
		expect(joined.status).toBe(200);
		expect(isRecord(joined.body) && joined.body.joined).toBe(true);
	});

	test("promotes the next host on leave and closes an empty room", async () => {
		const host = await setup();
		const roomId = await createRoom(host);
		await host.callRoute("POST", `/rooms/${roomId}/join`, { user: GUEST_USER, body: {} });

		const left = await host.callRoute("POST", `/rooms/${roomId}/leave`, { user: HOST_USER, body: {} });
		expect(left.status).toBe(200);
		expect(isRecord(left.body) && left.body.hostUserId).toBe(GUEST_USER.id);
		expect(memberActionData(host, "promote")).toMatchObject({ hostUserId: GUEST_USER.id });

		const closed = await host.callRoute("POST", `/rooms/${roomId}/leave`, { user: GUEST_USER, body: {} });
		expect(closed.status).toBe(200);
		expect(isRecord(closed.body) && closed.body.closed).toBe(true);
		expect(host.realtimeRoomClosures).toContainEqual({ roomId, reason: "empty" });
		expect(sendDataAt(host, "closed")).toMatchObject({ roomId, reason: "empty" });
		expect(await host.storage.get(`wt.room.${roomId}`)).toBeUndefined();
	});

	test("closes rooms when idle past the configured TTL", async () => {
		const host = await setup({ inviteTtlMinutes: 1 });
		const roomId = await createRoom(host);
		const state = await readStored(host.storage, `wt.room.${roomId}`, RoomStateSchema);
		if (state === undefined) throw new Error("room state missing");
		state.updatedAt = "2020-01-01T00:00:00.000Z";
		await host.storage.set(`wt.room.${roomId}`, state);

		expect((await host.callRoute("GET", `/rooms/${roomId}`, { user: HOST_USER })).status).toBe(404);
		expect(host.realtimeRoomClosures).toContainEqual({ roomId, reason: "expired" });
		expect((await host.callRoute("GET", "/rooms", { user: HOST_USER })).body).toEqual({ rooms: [] });
	});

	test("closes all rooms when the plugin is disabled", async () => {
		const host = await setup();
		const roomId = await createRoom(host);
		await host.emit("plugin.disabled", { pluginId: PLUGIN_ID });

		expect(host.realtimeRoomClosures).toContainEqual({ roomId, reason: "plugin_disabled" });
		expect(await host.storage.get(`wt.room.${roomId}`)).toBeUndefined();
	});
});
