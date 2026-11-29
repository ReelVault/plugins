import { definePlugin, ok } from "@reelvault/sdk/plugin";
import { config } from "./config";
import { WebhookManager } from "./src/webhook-manager";

let manager: WebhookManager | undefined;

export default definePlugin(config, {
	async setup(host) {
		const active = new WebhookManager(host, host.config);
		manager = active;

		host.logger.info("Webhooks plugin initialized", {
			onMediaReady: host.config.onMediaReady,
			onPlaybackStarted: host.config.onPlaybackStarted,
			onPlaybackStopped: host.config.onPlaybackStopped,
		});

		await host.routes.register({
			method: "GET",
			path: "/status",
			access: "admin",
			handler: async () => ok(await active.getStatus()),
		});

		await host.routes.register({
			method: "GET",
			path: "/history",
			access: "admin",
			handler: async () => ok(await active.getHistory()),
		});

		await host.routes.register({
			method: "POST",
			path: "/test",
			access: "admin",
			handler: async () => ok(await active.sendTest()),
		});

		await host.routes.register({
			method: "POST",
			path: "/clear-history",
			access: "admin",
			handler: async () => ok(await active.clearHistory()),
		});

		host.events.on("media.file.ready", async (payload) => {
			if (host.config.onMediaReady) await active.notifyMediaReady(payload.metadataId, payload.mediaFileId);
		});

		host.events.on("playback.lifecycle.started", async (payload) => {
			if (host.config.onPlaybackStarted) await active.notifyPlaybackStarted(payload.mediaFileId);
		});

		host.events.on("playback.lifecycle.stopped", async (payload) => {
			if (host.config.onPlaybackStopped) await active.notifyPlaybackStopped(payload.mediaFileId);
		});
	},

	onUnload() {
		manager?.dispose();
		manager = undefined;
	},
});
