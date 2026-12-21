import { describe, expect, test } from "bun:test";

import type { PluginFetch } from "@reelvault/sdk/plugin";
import { createPluginTestHost } from "@reelvault/sdk/testing";

import type { WebhooksConfig } from "./config";
import plugin from "./index";

const BASE_CONFIG: WebhooksConfig = {
	discordWebhookUrl: "",
	discordEnabled: false,
	telegramBotToken: "",
	telegramChatId: "",
	telegramEnabled: false,
	genericWebhookUrl: "",
	genericEnabled: false,
	serverPublicUrl: "",
	onMediaReady: false,
	onPlaybackStarted: false,
	onPlaybackStopped: false,
};

type Host = Parameters<NonNullable<typeof plugin.setup>>[0];
type Route = Parameters<Host["routes"]["register"]>[0];
type RouteRequest = Parameters<Route["handler"]>[0];

async function setup(config: WebhooksConfig) {
	const host = createPluginTestHost({ ...config });
	await plugin.setup(host as unknown as Host);
	const route = host.registeredRoutes.find((candidate) => candidate.method === "POST" && candidate.path === "/test");
	if (!route) throw new Error("POST /test is not registered");

	const callTest = async (): Promise<{ status: number; body: unknown }> => {
		const request: RouteRequest = {
			params: {},
			query: {},
			headers: {},
			body: undefined,
			user: { id: "admin", role: "admin" },
		};
		const response = await route.handler(request);
		return { status: response.status ?? 200, body: response.body };
	};
	return { host, callTest };
}

describe("webhooks admin test route", () => {
	test("answers with a client error when no target is configured and enabled", async () => {
		const { callTest } = await setup(BASE_CONFIG);

		const response = await callTest();

		expect(response.status).toBe(400);
		expect(response.body).toEqual(expect.objectContaining({ code: "validation.invalid_request" }));
	});

	test("answers with a delivery failure when every target rejects the notification", async () => {
		const config: WebhooksConfig = {
			...BASE_CONFIG,
			genericWebhookUrl: "https://example.test/hook",
			genericEnabled: true,
		};
		const { host, callTest } = await setup(config);
		const rejecting: PluginFetch = () => Promise.resolve(new Response("bad request", { status: 400 }));
		Object.assign(host.http, { fetch: rejecting });

		const response = await callTest();

		expect(response.status).toBe(502);
		expect(response.body).toEqual(expect.objectContaining({ code: "notifications.webhook_delivery_failed" }));
	});

	test("answers ok when the delivery succeeds but storing its log entry fails", async () => {
		const config: WebhooksConfig = {
			...BASE_CONFIG,
			genericWebhookUrl: "https://example.test/hook",
			genericEnabled: true,
		};
		const { host, callTest } = await setup(config);
		const accepting: PluginFetch = () => Promise.resolve(new Response("ok", { status: 204 }));
		Object.assign(host.http, { fetch: accepting });
		Object.assign(host.storage, {
			set: () => Promise.reject(new Error("storage unavailable")),
			update: () => Promise.reject(new Error("storage unavailable")),
		});

		const response = await callTest();

		expect(response.status).toBe(200);
		expect(response.body).toEqual(
			expect.objectContaining({
				success: true,
				message: "Delivered to 1/1 targets.",
			}),
		);
	});

	test("answers ok when at least one target accepts the notification", async () => {
		const config: WebhooksConfig = {
			...BASE_CONFIG,
			genericWebhookUrl: "https://example.test/hook",
			genericEnabled: true,
		};
		const { host, callTest } = await setup(config);
		const accepting: PluginFetch = () => Promise.resolve(new Response("ok", { status: 204 }));
		Object.assign(host.http, { fetch: accepting });

		const response = await callTest();

		expect(response.status).toBe(200);
		expect(response.body).toEqual(
			expect.objectContaining({
				success: true,
				message: "Delivered to 1/1 targets.",
			}),
		);
	});
});
