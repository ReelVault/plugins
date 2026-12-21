import { describe, expect, test } from "bun:test";

import { createPluginTestHost } from "@reelvault/sdk/testing";

import type { WebhooksConfig } from "../plugins/webhooks/config";
import { WebhookManager } from "../plugins/webhooks/src/webhook-manager";
import type { WebhookDeliveryLog } from "../plugins/webhooks/types";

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

/** Legacy single-key log entries sized to sit just under the 64 KiB storage value limit. */
function legacyLogEntries(): WebhookDeliveryLog[] {
	const entries: WebhookDeliveryLog[] = [];
	for (let index = 0; index < 100; index += 1) {
		const entry: WebhookDeliveryLog = {
			id: `legacy-${index}`,
			timestamp: "2026-01-01T00:00:00.000Z",
			target: "generic",
			event: "media.ready",
			success: true,
			title: "t".repeat(600),
			details: "d".repeat(50),
		};
		if (new TextEncoder().encode(JSON.stringify([...entries, entry])).byteLength > 63_000) break;
		entries.push(entry);
	}
	return entries;
}

describe("webhook delivery log", () => {
	test("an oversized legacy log is migrated bounded and does not break delivery", async () => {
		const host = createPluginTestHost({ config });
		const legacy = legacyLogEntries();
		expect(legacy.length).toBeGreaterThan(60);
		await host.storage.set("delivery_log", legacy);
		let attempts = 0;
		Object.assign(host.http, {
			fetch: () => {
				attempts++;
				return Promise.resolve(new Response("ok", { status: 204 }));
			},
		});
		const manager = new WebhookManager(host, config);

		await manager.notifyMediaReady("m".repeat(4_000), "f".repeat(4_000));

		expect(attempts).toBe(1);
		const { history } = await manager.getHistory();
		expect(history).toHaveLength(legacy.length + 1);
		expect(history[0]?.event).toBe("media.ready");
		expect(history[0]?.details?.length).toBeLessThanOrEqual(200);
		expect(history.every((entry) => entry.title.length <= 200 && (entry.details ?? "").length <= 200)).toBe(true);
		expect(await host.storage.get("delivery_log")).toBeUndefined();
		for (const key of await host.storage.list("delivery_log.entry.")) {
			const stored: unknown = await host.storage.get(key);
			expect(new TextEncoder().encode(JSON.stringify(stored)).byteLength).toBeLessThanOrEqual(65_536);
		}
	});

	test("keeps at most 100 entries, newest first, one key per entry, and clear removes them", async () => {
		const host = createPluginTestHost({ config });
		Object.assign(host.http, {
			fetch: () => Promise.resolve(new Response("ok", { status: 204 })),
		});
		const manager = new WebhookManager(host, config);

		for (let index = 0; index < 120; index += 1) await manager.notifyPlaybackStarted(`file-${index}`);

		const { history } = await manager.getHistory();
		expect(history).toHaveLength(100);
		expect(history[0]?.details).toBe("file-119");
		expect(history.at(-1)?.details).toBe("file-20");
		// Per-entry storage (not the old single-key array): one key per retained
		// entry, the index holds exactly those ids, and no legacy array remains.
		expect(await host.storage.list("delivery_log.entry.")).toHaveLength(100);
		const index: unknown = await host.storage.get("delivery_log_index");
		expect(Array.isArray(index) ? index.length : undefined).toBe(100);
		expect(await host.storage.get("delivery_log")).toBeUndefined();

		await manager.clearHistory();

		expect((await manager.getHistory()).history).toEqual([]);
		expect(await host.storage.list("delivery_log.entry.")).toEqual([]);
		expect(await host.storage.get("delivery_log_index")).toBeUndefined();
	});

	test("a failed legacy migration is retried by the next delivery", async () => {
		const host = createPluginTestHost({ config });
		let attempts = 0;
		Object.assign(host.http, {
			fetch: () => {
				attempts++;
				return Promise.resolve(new Response("ok", { status: 204 }));
			},
		});
		await host.storage.set("delivery_log", [
			{
				id: "legacy-1",
				timestamp: "2026-01-01T00:00:00.000Z",
				target: "generic",
				event: "media.ready",
				success: true,
				title: "Old delivery",
			},
		]);
		const originalSet = host.storage.set;
		let failNextSet = true;
		Object.assign(host.storage, {
			set: (key: string, value: unknown) => {
				if (failNextSet) {
					failNextSet = false;
					return Promise.reject(new Error("storage unavailable"));
				}
				return originalSet(key, value);
			},
		});
		const manager = new WebhookManager(host, config);

		await manager.notifyPlaybackStarted("file-1");
		await manager.notifyPlaybackStarted("file-2");

		expect(attempts).toBe(2);
		const { history } = await manager.getHistory();
		expect(history.map((entry) => entry.details ?? entry.title)).toEqual(["file-2", "Old delivery"]);
		expect(await host.storage.get("delivery_log")).toBeUndefined();
	});

	test("a failing log write does not fail delivery", async () => {
		const host = createPluginTestHost({ config });
		let attempts = 0;
		Object.assign(host.http, {
			fetch: () => {
				attempts++;
				return Promise.resolve(new Response("ok", { status: 204 }));
			},
		});
		Object.assign(host.storage, {
			set: () => Promise.reject(new Error("storage unavailable")),
			update: () => Promise.reject(new Error("storage unavailable")),
		});
		const manager = new WebhookManager(host, config);

		await manager.notifyPlaybackStarted("file-1");

		expect(attempts).toBe(1);
		expect(host.logs.some((entry) => entry.level === "warn" && entry.message.includes("Failed to store webhook delivery log"))).toBe(true);
		expect((await manager.getHistory()).history).toEqual([]);
	});

	test("history falls back to the bounded legacy log when migration fails", async () => {
		const host = createPluginTestHost({ config });
		await host.storage.set("delivery_log", [
			{
				id: "legacy-1",
				timestamp: "2026-01-01T00:00:00.000Z",
				target: "generic",
				event: "media.ready",
				success: true,
				title: "t".repeat(600),
			},
			{
				id: "legacy-2",
				timestamp: "2026-01-02T00:00:00.000Z",
				target: "generic",
				event: "media.ready",
				success: false,
				title: "Newer delivery",
			},
		]);
		Object.assign(host.storage, {
			set: () => Promise.reject(new Error("storage unavailable")),
		});
		const manager = new WebhookManager(host, config);

		const { history } = await manager.getHistory();

		expect(history.map((entry) => entry.id)).toEqual(["legacy-1", "legacy-2"]);
		expect(history.every((entry) => entry.title.length <= 200)).toBe(true);
		expect(host.logs.some((entry) => entry.level === "warn" && entry.message.includes("falling back to the legacy log"))).toBe(true);
	});

	test("migration bounds corrupt legacy timestamp and enum fields instead of failing forever", async () => {
		const host = createPluginTestHost({ config });
		await host.storage.set("delivery_log", [
			{
				id: "legacy-1",
				timestamp: "t".repeat(5_000),
				target: "x".repeat(5_000),
				event: "y".repeat(5_000),
				success: true,
				statusCode: "z".repeat(5_000),
				title: "Old delivery",
			},
		]);
		const manager = new WebhookManager(host, config);

		const { history } = await manager.getHistory();

		expect(history).toHaveLength(1);
		expect(history[0]?.timestamp.length).toBeLessThanOrEqual(64);
		expect(history[0]?.target).toBe("generic");
		expect(history[0]?.event).toBe("test");
		expect(history[0]?.statusCode).toBeUndefined();
		expect(history[0]?.title).toBe("Old delivery");
		expect(await host.storage.get("delivery_log")).toBeUndefined();
	});

	test("a legacy entry with corrupt error/details fields survives migration and later deliveries are logged", async () => {
		const host = createPluginTestHost({ config });
		Object.assign(host.http, {
			fetch: () => Promise.resolve(new Response("ok", { status: 204 })),
		});
		await host.storage.set("delivery_log", [
			{
				id: "legacy-1",
				timestamp: "2026-01-01T00:00:00.000Z",
				target: "generic",
				event: "media.ready",
				success: false,
				error: 123,
				details: {},
				title: "Old delivery",
			},
		]);
		const manager = new WebhookManager(host, config);

		const migrated = await manager.getHistory();

		expect(migrated.history).toHaveLength(1);
		expect(migrated.history[0]?.title).toBe("Old delivery");
		expect(migrated.history[0]?.error).toBeUndefined();
		expect(migrated.history[0]?.details).toBeUndefined();
		expect(await host.storage.get("delivery_log")).toBeUndefined();

		await manager.notifyPlaybackStarted("file-1");

		const { history } = await manager.getHistory();
		expect(history.map((entry) => entry.details ?? entry.title)).toEqual(["file-1", "Old delivery"]);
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
