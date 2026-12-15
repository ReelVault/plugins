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

describe("webhook status", () => {
	test("status version equals the packaged plugin.json version", async () => {
		const manifest: unknown = JSON.parse(await Bun.file(new URL("../plugins/webhooks/plugin.json", import.meta.url)).text());
		const packagedVersion = typeof manifest === "object" && manifest !== null ? Reflect.get(manifest, "version") : undefined;
		expect(typeof packagedVersion).toBe("string");

		const host = createPluginTestHost({ config });
		const manager = new WebhookManager(host, config);
		const status = await manager.getStatus();

		expect(status.version).toBe(packagedVersion);
	});
});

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
