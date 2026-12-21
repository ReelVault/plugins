import { describe, expect, spyOn, test } from "bun:test";

import type { OutgoingNotification } from "@reelvault/sdk/plugin";
import { createPluginTestHost } from "@reelvault/sdk/testing";

import type { NotifyWebhookConfig } from "./config";
import plugin from "./index";

const BASE_CONFIG: NotifyWebhookConfig = {
	webhookUrl: "https://hooks.example.test/reelvault",
	authorizationHeader: "",
	notifyNewEpisodes: true,
	notifySystem: true,
};

type Host = Parameters<NonNullable<typeof plugin.setup>>[0];

const NOTIFICATION: OutgoingNotification = {
	id: "notification-1",
	userId: "user-1",
	type: "new_episode",
	title: "New episode available",
	message: "Friends S01E02",
	link: "/details/meta-1",
	data: { seriesId: "meta-1" },
};

interface RecordedCall {
	url: string;
	init: RequestInit | undefined;
}

function inputUrl(input: RequestInfo | URL): string {
	if (typeof input === "string") return input;
	if (input instanceof URL) return input.href;
	return input.url;
}

function jsonBody(call: RecordedCall | undefined): unknown {
	const body = call?.init?.body;
	if (typeof body !== "string") throw new Error("expected a JSON string request body");
	return JSON.parse(body);
}

async function setup(
	overrides: Partial<NotifyWebhookConfig> = {},
	response: () => Promise<Response> = () => Promise.resolve(new Response(null, { status: 204 })),
) {
	const config = { ...BASE_CONFIG, ...overrides };
	const host = createPluginTestHost({ ...config });
	// The SDK test host logger is a no-op; spy on it to assert the warning without a global log store.
	const warn = spyOn(host.logger, "warn");
	const calls: RecordedCall[] = [];
	Object.assign(host.http, {
		fetch: (input: RequestInfo | URL, init?: RequestInit) => {
			calls.push({ url: inputUrl(input), init });
			return response();
		},
	});
	await plugin.setup(host as unknown as Host);
	const channel = host.registeredChannels.find((candidate) => candidate.id === "notify-webhook");
	if (!channel) throw new Error("notify-webhook channel is not registered");
	return { host, channel, calls, warn };
}

describe("notify-webhook channel", () => {
	test("posts the notification as JSON with the configured authorization header", async () => {
		const { channel, calls } = await setup({ authorizationHeader: "Bearer secret-token" });

		await channel.deliver(NOTIFICATION);

		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toBe(BASE_CONFIG.webhookUrl);
		expect(calls[0]?.init?.method).toBe("POST");
		expect(calls[0]?.init?.headers).toEqual({
			"content-type": "application/json",
			authorization: "Bearer secret-token",
		});
		expect(jsonBody(calls[0])).toEqual({
			id: "notification-1",
			type: "new_episode",
			title: "New episode available",
			message: "Friends S01E02",
			link: "/details/meta-1",
			data: { seriesId: "meta-1" },
		});
	});

	test("omits the authorization header when none is configured and normalizes absent optional fields", async () => {
		const { channel, calls } = await setup({ authorizationHeader: "" });

		await channel.deliver({ id: "notification-2", userId: "user-2", type: "plugin", title: "Plugin alert" });

		expect(calls[0]?.init?.headers).toEqual({ "content-type": "application/json" });
		expect(jsonBody(calls[0])).toEqual({
			id: "notification-2",
			type: "plugin",
			title: "Plugin alert",
			message: null,
			link: null,
			data: {},
		});
	});

	test("does nothing when no webhook URL is configured", async () => {
		const { channel, calls } = await setup({ webhookUrl: "" });

		await channel.deliver(NOTIFICATION);

		expect(calls).toEqual([]);
	});

	test("honours the new-episode and system notification filters", async () => {
		const episodesOff = await setup({ notifyNewEpisodes: false });
		await episodesOff.channel.deliver(NOTIFICATION);
		expect(episodesOff.calls).toHaveLength(0);
		await episodesOff.channel.deliver({ ...NOTIFICATION, type: "plugin" });
		expect(episodesOff.calls).toHaveLength(1);

		const systemOff = await setup({ notifySystem: false });
		await systemOff.channel.deliver({ ...NOTIFICATION, type: "plugin" });
		expect(systemOff.calls).toHaveLength(0);
		await systemOff.channel.deliver(NOTIFICATION);
		expect(systemOff.calls).toHaveLength(1);
	});

	test("logs a warning when the endpoint rejects the delivery", async () => {
		const { channel, warn } = await setup({}, () => Promise.resolve(new Response("bad", { status: 502 })));

		await channel.deliver(NOTIFICATION);

		expect(warn).toHaveBeenCalledWith("Webhook delivery rejected", { status: 502, type: "new_episode" });
	});
});
