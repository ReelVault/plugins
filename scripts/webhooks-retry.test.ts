import { describe, expect, test } from "bun:test";
import { createPluginTestHost } from "@reelvault/sdk/testing";
import type { WebhooksConfig } from "../plugins/webhooks/config";
import { WebhookManager } from "../plugins/webhooks/src/webhook-manager";

const config: WebhooksConfig = {
	discordWebhookUrl: "",
	discordEnabled: false,
	telegramBotToken: "",
	telegramChatId: "",
	telegramEnabled: false,
	genericWebhookUrl: "https://example.test/hook",
	genericEnabled: true,
	serverPublicUrl: "",
	onMediaReady: false,
	onPlaybackStarted: false,
	onPlaybackStopped: false,
};

describe("webhook delivery", () => {
	test("unload cancels a queued retry instead of letting its timer outlive the plugin", async () => {
		const host = createPluginTestHost({ config });
		let attempts = 0;
		Object.assign(host.http, {
			fetch: () => {
				attempts++;
				return Promise.resolve(new Response("busy", { status: 503 }));
			},
		});
		const manager = new WebhookManager(host, config);

		const delivery = manager.notifyPlaybackStarted("file-1");
		await Bun.sleep(5);
		manager.dispose();
		await delivery;

		expect(attempts).toBe(1);
	}, 500);
});
