import type { PluginHost } from "@reelvault/sdk/plugin";

import type { WebhooksConfig } from "../config";
import manifest from "../plugin.json" with { type: "json" };
import type { WebhookDeliveryLog, WebhookEventName, WebhooksStatusResponse, WebhookTarget, WebhookTestResult } from "../types";

/** Legacy single-key log (`webhook-manager` before per-entry keys); migrated once into {@link LOG_INDEX_KEY} + per-entry keys. */
const LEGACY_LOG_KEY = "delivery_log";
const LOG_INDEX_KEY = "delivery_log_index";
const LOG_ENTRY_PREFIX = "delivery_log.entry.";
const MAX_LOG_ENTRIES = 100;
/** Stored log fields are display excerpts only; the webhook payload itself keeps the full text. */
const MAX_LOG_TITLE_LENGTH = 200;
const MAX_LOG_DETAILS_LENGTH = 200;
const MAX_LOG_ERROR_LENGTH = 256;
const MAX_LOG_TIMESTAMP_LENGTH = 64;
const LOG_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

interface DeliveryResult {
	success: boolean;
	statusCode?: number;
	error?: string;
}

interface WebhookPayload {
	event: WebhookEventName;
	title: string;
	details?: string;
	timestamp: string;
}

/** Sends event notifications to Discord / Telegram / a generic JSON endpoint. */
/** Waits between delivery attempts: one initial try, then retries after these delays. */
const RETRY_DELAYS_MS = [1_000, 4_000];

/** Network errors, rate limiting and server errors may clear up; any other HTTP status will not. */
function isRetryable(result: DeliveryResult): boolean {
	return result.statusCode === undefined || result.statusCode === 429 || result.statusCode >= 500;
}

export class WebhookManager {
	private readonly host: PluginHost;
	private readonly config: WebhooksConfig;
	private readonly cancellation = new AbortController();
	private migration: Promise<void> | undefined;

	constructor(host: PluginHost, config: WebhooksConfig) {
		this.host = host;
		this.config = config;
	}

	/** Stops queued retry sleeps so no timer outlives plugin unload. */
	dispose(): void {
		this.cancellation.abort();
	}

	/** Resolves false when the wait was cut short by unload. */
	private waitForRetry(delayMs: number): Promise<boolean> {
		const { signal } = this.cancellation;
		if (signal.aborted) return Promise.resolve(false);

		return new Promise((resolve) => {
			const pending: { timer?: ReturnType<typeof setTimeout> } = {};
			const onAbort = () => {
				if (pending.timer !== undefined) clearTimeout(pending.timer);
				signal.removeEventListener("abort", onAbort);
				resolve(false);
			};
			pending.timer = setTimeout(() => {
				signal.removeEventListener("abort", onAbort);
				resolve(true);
			}, delayMs);
			signal.addEventListener("abort", onAbort, { once: true });
		});
	}

	async getStatus(): Promise<WebhooksStatusResponse> {
		const log = await this.getLog();
		const successful = log.filter((entry) => entry.success).length;
		const last = log[0];
		return {
			enabled: this.activeTargets().length > 0,
			version: manifest.version,
			config: {
				discordConfigured: Boolean(this.config.discordWebhookUrl),
				discordEnabled: this.config.discordEnabled,
				telegramConfigured: Boolean(this.config.telegramBotToken && this.config.telegramChatId),
				telegramEnabled: this.config.telegramEnabled,
				genericConfigured: Boolean(this.config.genericWebhookUrl),
				genericEnabled: this.config.genericEnabled,
				events: {
					onMediaReady: this.config.onMediaReady,
					onPlaybackStarted: this.config.onPlaybackStarted,
					onPlaybackStopped: this.config.onPlaybackStopped,
				},
				...(this.config.serverPublicUrl ? { serverPublicUrl: this.config.serverPublicUrl } : {}),
			},
			statistics: {
				totalDeliveries: log.length,
				successfulDeliveries: successful,
				failedDeliveries: log.length - successful,
				...(last ? { lastDeliveryAt: last.timestamp } : {}),
			},
		};
	}

	async getHistory(): Promise<{ history: WebhookDeliveryLog[] }> {
		return { history: await this.getLog() };
	}

	async clearHistory(): Promise<{ success: boolean; message: string }> {
		// Let an in-flight legacy migration settle first so it cannot resurrect cleared entries:
		// the reset happens only after the shared run settles, so no concurrent caller can
		// start a second migration while this clear is still awaiting the first.
		const pendingMigration = this.migration;
		if (pendingMigration !== undefined) {
			try {
				await pendingMigration;
			} catch {
				// A failed migration is retried by the next caller; clearing deletes the legacy key either way.
			}
			if (this.migration === pendingMigration) this.migration = undefined;
		}

		const entryKeys = (await this.host.storage.list(LOG_ENTRY_PREFIX)).filter((key) => key.startsWith(LOG_ENTRY_PREFIX));
		await Promise.all([
			...entryKeys.map((key) => this.host.storage.delete(key)),
			this.host.storage.delete(LOG_INDEX_KEY),
			this.host.storage.delete(LEGACY_LOG_KEY),
		]);
		return { success: true, message: "Delivery history cleared." };
	}

	async sendTest(): Promise<WebhookTestResult> {
		const targets = this.activeTargets();
		if (targets.length === 0) {
			return { success: false, message: "No webhook targets are configured and enabled." };
		}

		const results: WebhookTestResult["results"] = {};
		let succeeded = 0;
		for (const target of targets) {
			const result = await this.deliver(target, "test", "ReelVault test notification", "This is a test message from the Webhooks plugin.");
			results[target] = { success: result.success, ...(result.error ? { error: result.error } : {}) };
			if (result.success) succeeded++;
		}

		return { success: succeeded > 0, message: `Delivered to ${succeeded}/${targets.length} targets.`, results };
	}

	async notifyMediaReady(metadataId: string, mediaFileId: string): Promise<void> {
		let title = "New media available";
		try {
			const metadata = await this.host.metadata.get(metadataId);
			if (metadata?.title) title = metadata.title;
		} catch {
			// Metadata lookup is best-effort — never block a notification.
		}
		await this.broadcast("media.ready", title, `${metadataId} · ${mediaFileId}`);
	}

	async notifyPlaybackStarted(mediaFileId: string): Promise<void> {
		await this.broadcast("playback.started", "Playback started", mediaFileId);
	}

	async notifyPlaybackStopped(mediaFileId: string): Promise<void> {
		await this.broadcast("playback.stopped", "Playback stopped", mediaFileId);
	}

	private async broadcast(event: WebhookEventName, title: string, details: string): Promise<void> {
		// Targets deliver in parallel: a slow endpoint must not hold up the others.
		await Promise.all(this.activeTargets().map((target) => this.deliver(target, event, title, details)));
	}

	private activeTargets(): WebhookTarget[] {
		const targets: WebhookTarget[] = [];
		if (this.config.discordEnabled && this.config.discordWebhookUrl) targets.push("discord");
		if (this.config.telegramEnabled && this.config.telegramBotToken && this.config.telegramChatId) targets.push("telegram");
		if (this.config.genericEnabled && this.config.genericWebhookUrl) targets.push("generic");
		return targets;
	}

	private async deliver(target: WebhookTarget, event: WebhookEventName, title: string, details: string): Promise<DeliveryResult> {
		const timestamp = new Date().toISOString();
		const result = await this.sendWithRetry(target, { event, title, details, timestamp });
		await this.appendLog({
			id: crypto.randomUUID(),
			timestamp,
			target,
			event,
			success: result.success,
			title,
			details,
			...(result.statusCode !== undefined ? { statusCode: result.statusCode } : {}),
			...(result.error ? { error: result.error } : {}),
		});
		return result;
	}

	private async send(target: WebhookTarget, payload: WebhookPayload): Promise<DeliveryResult> {
		const text = `${payload.title}${payload.details ? `\n${payload.details}` : ""}`;
		const init: RequestInit = {
			method: "POST",
			headers: { "content-type": "application/json" },
			signal: AbortSignal.timeout(10_000),
		};

		try {
			if (target === "telegram") {
				const url = `https://api.telegram.org/bot${this.config.telegramBotToken}/sendMessage`;
				const response = await this.host.http.fetch(url, {
					...init,
					body: JSON.stringify({ chat_id: this.config.telegramChatId, text, disable_web_page_preview: true }),
				});
				return this.toResult(response.status, await response.text());
			}

			if (target === "discord") {
				const response = await this.host.http.fetch(this.config.discordWebhookUrl, {
					...init,
					body: JSON.stringify({ content: `**${payload.title}**${payload.details ? `\n${payload.details}` : ""}` }),
				});
				return this.toResult(response.status, await response.text());
			}

			const response = await this.host.http.fetch(this.config.genericWebhookUrl, {
				...init,
				body: JSON.stringify({
					source: "reelvault",
					event: payload.event,
					title: payload.title,
					details: payload.details,
					timestamp: payload.timestamp,
					...(this.config.serverPublicUrl ? { server: this.config.serverPublicUrl } : {}),
				}),
			});
			return this.toResult(response.status, await response.text());
		} catch (error) {
			return { success: false, error: error instanceof Error ? error.message : String(error) };
		}
	}

	/** One delivery plus retries for failures that can succeed later; a rejected request is final. */
	private async sendWithRetry(target: WebhookTarget, payload: WebhookPayload): Promise<DeliveryResult> {
		let result = await this.send(target, payload);
		for (const delayMs of RETRY_DELAYS_MS) {
			if (result.success || !isRetryable(result)) break;

			if (!(await this.waitForRetry(delayMs))) break;
			result = await this.send(target, payload);
		}

		return result;
	}

	private toResult(status: number, body: string): DeliveryResult {
		if (status >= 200 && status < 300) return { success: true, statusCode: status };
		const excerpt = body.length > 200 ? `${body.slice(0, 200)}…` : body;
		return { success: false, statusCode: status, error: `HTTP ${status}${excerpt ? `: ${excerpt}` : ""}` };
	}

	/**
	 * Best-effort read: a failed migration (or a transient index read failure) falls
	 * back to the still-present legacy array, and then to an empty log, instead of
	 * failing `/history` / `/status` while storage is unavailable.
	 */
	private async getLog(): Promise<WebhookDeliveryLog[]> {
		try {
			await this.ensureMigrated();
			const ids = logIndexIds(await this.host.storage.get(LOG_INDEX_KEY)).slice(0, MAX_LOG_ENTRIES);
			const entries = await Promise.all(
				ids.map(async (id) => {
					const raw: unknown = await this.host.storage.get(logEntryKey(id));
					return isDeliveryLog(raw) ? raw : undefined;
				}),
			);
			return entries.filter((entry): entry is WebhookDeliveryLog => entry !== undefined);
		} catch (error) {
			this.host.logger.warn("Failed to read the migrated webhook delivery log — falling back to the legacy log", {
				error: error instanceof Error ? error.message : String(error),
			});
			return this.readLegacyLog();
		}
	}

	/** The pre-migration array, bounded the same way as stored entries; empty when unavailable. */
	private async readLegacyLog(): Promise<WebhookDeliveryLog[]> {
		try {
			const legacy: unknown = await this.host.storage.get(LEGACY_LOG_KEY);
			if (!Array.isArray(legacy)) return [];
			return legacy
				.filter((entry) => isDeliveryLog(entry))
				.map((entry) => boundedLogEntry(entry))
				.slice(0, MAX_LOG_ENTRIES);
		} catch {
			// Storage is unavailable; the caller already warned about the primary read failure.
			return [];
		}
	}

	/**
	 * Best-effort: the webhook was already sent, so a log failure must never
	 * fail the delivery (which would make `/test` report 500 after success).
	 * Each entry lives under its own key, so no single stored value can grow
	 * past the host's per-value limit (the old single-key array could).
	 */
	private async appendLog(entry: WebhookDeliveryLog): Promise<void> {
		const bounded = boundedLogEntry(entry);
		try {
			await this.ensureMigrated();
			await this.host.storage.set(logEntryKey(bounded.id), bounded);

			// Atomic read-modify-write of the index: the host serializes concurrent appends per key.
			let evicted: string[] = [];
			await this.host.storage.update(LOG_INDEX_KEY, (raw) => {
				const combined = [bounded.id, ...logIndexIds(raw).filter((id) => id !== bounded.id)];
				evicted = combined.slice(MAX_LOG_ENTRIES);
				return combined.slice(0, MAX_LOG_ENTRIES);
			});
			// Evicted keys are cleanup only: an orphan stays invisible (not indexed) and clearHistory removes it.
			await Promise.allSettled(evicted.map((id) => this.host.storage.delete(logEntryKey(id))));
		} catch (error) {
			this.host.logger.warn("Failed to store webhook delivery log entry — continuing without it", {
				target: bounded.target,
				event: bounded.event,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/** Every caller shares one run, so no write can interleave with the legacy move. */
	private ensureMigrated(): Promise<void> {
		this.migration ??= this.runMigration();

		return this.migration;
	}

	/** A failed run clears the shared promise so the next caller retries the (idempotent) migration. */
	private async runMigration(): Promise<void> {
		try {
			await this.migrateLegacyLog();
		} catch (error) {
			this.migration = undefined;
			throw error;
		}
	}

	/** Each step can run again, so an interrupted move is safe; a failed run is retried by the next caller. */
	private async migrateLegacyLog(): Promise<void> {
		const legacy: unknown = await this.host.storage.get(LEGACY_LOG_KEY);
		if (legacy === undefined) return;
		if (!Array.isArray(legacy)) {
			this.host.logger.warn("Keeping invalid legacy webhook delivery log storage", { key: LEGACY_LOG_KEY });
			return;
		}

		const retained: WebhookDeliveryLog[] = [];
		const seen = new Set<string>();
		for (const item of legacy) {
			if (!isDeliveryLog(item) || seen.has(item.id) || !isStorableLogId(item.id)) continue;
			seen.add(item.id);
			retained.push(boundedLogEntry(item));
			if (retained.length >= MAX_LOG_ENTRIES) break;
		}

		for (const entry of retained) await this.host.storage.set(logEntryKey(entry.id), entry);
		const legacyIds = retained.map((entry) => entry.id);
		await this.host.storage.update(LOG_INDEX_KEY, (current) => {
			const existing = logIndexIds(current);
			return [...existing, ...legacyIds.filter((id) => !existing.includes(id))].slice(0, MAX_LOG_ENTRIES);
		});
		await this.host.storage.delete(LEGACY_LOG_KEY);
	}
}

function isDeliveryLog(value: unknown): value is WebhookDeliveryLog {
	if (typeof value !== "object" || value === null) return false;
	if (!("id" in value) || typeof value.id !== "string") return false;
	if (!("timestamp" in value) || typeof value.timestamp !== "string") return false;
	if (!("title" in value) || typeof value.title !== "string") return false;
	return true;
}

function logEntryKey(id: string): string {
	return `${LOG_ENTRY_PREFIX}${id}`;
}

function isStorableLogId(id: string): boolean {
	return LOG_ID_PATTERN.test(id) && logEntryKey(id).length <= 128;
}

/** The stored index: newest-first ids that can be entry keys, in stored order. */
function logIndexIds(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is string => typeof item === "string" && isStorableLogId(item));
}

function truncateLogText(value: string, maxLength: number): string {
	return value.length <= maxLength ? value : `${value.slice(0, maxLength - 1)}…`;
}

/**
 * Bounds every stored field so one entry value stays far below the host's per-value
 * limit; unknown legacy fields are dropped. Corrupt legacy enum values (which the
 * migration guard does not validate) normalize to a valid member so the stored
 * entry keeps its typed shape instead of failing every future write.
 */
function boundedLogEntry(entry: WebhookDeliveryLog): WebhookDeliveryLog {
	return {
		id: entry.id,
		timestamp: truncateLogText(entry.timestamp, MAX_LOG_TIMESTAMP_LENGTH),
		target: boundedTarget(entry.target),
		event: boundedEvent(entry.event),
		success: boundedSuccess(entry.success),
		title: truncateLogText(entry.title, MAX_LOG_TITLE_LENGTH),
		...(typeof entry.statusCode === "number" && Number.isFinite(entry.statusCode) ? { statusCode: entry.statusCode } : {}),
		...(typeof entry.error === "string" ? { error: truncateLogText(entry.error, MAX_LOG_ERROR_LENGTH) } : {}),
		...(typeof entry.details === "string" ? { details: truncateLogText(entry.details, MAX_LOG_DETAILS_LENGTH) } : {}),
	};
}

function boundedSuccess(value: unknown): boolean {
	return value === true;
}

function boundedTarget(value: string): WebhookTarget {
	return value === "discord" || value === "telegram" || value === "generic" ? value : "generic";
}

function boundedEvent(value: string): WebhookEventName {
	return value === "media.ready" || value === "playback.started" || value === "playback.stopped" || value === "test" ? value : "test";
}
