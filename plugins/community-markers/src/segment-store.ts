import { PLUGIN_MAX_STORAGE_KEY_LENGTH } from "@reelvault/sdk/common";
import type { PluginHost } from "@reelvault/sdk/plugin";

import type { SegmentSubmission, SegmentType } from "../types";

export const MAX_LABEL_LENGTH = 200;
export const MAX_SEGMENTS_PER_FILE = 200;
export const MAX_SEGMENTS_PER_USER_PER_FILE = 50;
export const MAX_SEGMENTS_PER_USER_TOTAL = 500;
export const MAX_VOTES_PER_SEGMENT = 500;
export const DEFAULT_ADMIN_PAGE_SIZE = 100;
export const MAX_ADMIN_PAGE_SIZE = 200;

const SEGMENT_KEY_PREFIX = "segment.";
const FILE_INDEX_PREFIX = "segments.";
const USER_INDEX_PREFIX = "author.";
const LEGACY_SEGMENT_PREFIX = "media_segments_";
export const MAX_MEDIA_FILE_ID_LENGTH = PLUGIN_MAX_STORAGE_KEY_LENGTH - Math.max(FILE_INDEX_PREFIX.length, LEGACY_SEGMENT_PREFIX.length);
const SEGMENT_TYPES: ReadonlySet<string> = new Set(["intro", "credits", "recap", "chapter", "highlight"]);

class SegmentLimitReached extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isSegmentType(value: unknown): value is SegmentType {
	return typeof value === "string" && SEGMENT_TYPES.has(value);
}

export function isSegmentStatus(value: unknown): value is SegmentSubmission["status"] {
	return value === "pending" || value === "approved" || value === "rejected" || value === "hidden";
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item: unknown) => typeof item === "string");
}

function isValidDate(value: unknown): value is string {
	return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

export function isSegmentSubmission(value: unknown): value is SegmentSubmission {
	if (!isRecord(value)) return false;
	return (
		typeof value.id === "string" &&
		value.id.length > 0 &&
		typeof value.mediaFileId === "string" &&
		value.mediaFileId.length > 0 &&
		isSegmentType(value.type) &&
		typeof value.startSeconds === "number" &&
		Number.isFinite(value.startSeconds) &&
		typeof value.endSeconds === "number" &&
		Number.isFinite(value.endSeconds) &&
		(value.label === undefined || typeof value.label === "string") &&
		typeof value.submittedByUserId === "string" &&
		(value.submittedByProfileId === undefined || typeof value.submittedByProfileId === "string") &&
		isValidDate(value.createdAt) &&
		isValidDate(value.updatedAt) &&
		isStringArray(value.upvotes) &&
		isStringArray(value.downvotes) &&
		typeof value.score === "number" &&
		Number.isFinite(value.score) &&
		isSegmentStatus(value.status)
	);
}

function parseKeyList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const keys: string[] = [];
	const seen = new Set<string>();
	for (const item of value) {
		if (typeof item !== "string" || item.length === 0 || seen.has(item)) continue;
		seen.add(item);
		keys.push(item);
	}
	return keys;
}

function segmentKeyFor(createdAt: string, id: string): string {
	const timestamp = Date.parse(createdAt);
	const safeTimestamp = Number.isFinite(timestamp) && timestamp >= 0 ? timestamp : 0;
	return `${SEGMENT_KEY_PREFIX}${String(safeTimestamp).padStart(15, "0")}.${id}`;
}

function fileIndexKey(mediaFileId: string): string {
	return `${FILE_INDEX_PREFIX}${mediaFileId}`;
}

function userIndexKey(userId: string): string {
	return `${USER_INDEX_PREFIX}${userId}`;
}

function legacyKeyFor(mediaFileId: string): string {
	return `${LEGACY_SEGMENT_PREFIX}${mediaFileId}`;
}

/**
 * Stores one segment per storage key, with a small per-media-file key index and
 * a per-user key index. This keeps each value well below the host's 64 KiB
 * per-key cap and bounds both storage and admin-scan work.
 */
export class SegmentStore {
	private readonly host: PluginHost;
	private readonly mediaFileLocks = new Map<string, Promise<unknown>>();
	private readonly warnedLegacyMediaFiles = new Set<string>();

	constructor(host: PluginHost) {
		this.host = host;
	}

	async withMediaFileLock<T>(mediaFileId: string, operation: () => Promise<T>): Promise<T> {
		const previous = this.mediaFileLocks.get(mediaFileId) ?? Promise.resolve();
		const run = (async (): Promise<T> => {
			try {
				await previous;
			} catch {
				// A failed predecessor must not block queued operations.
			}
			return operation();
		})();
		this.mediaFileLocks.set(mediaFileId, run);
		try {
			return await run;
		} finally {
			if (this.mediaFileLocks.get(mediaFileId) === run) {
				this.mediaFileLocks.delete(mediaFileId);
			}
		}
	}

	/** Reads all segments for one media file, migrating the old per-file array on first access. */
	async loadSegments(mediaFileId: string): Promise<SegmentSubmission[]> {
		return (await this.loadIndexedSegments(mediaFileId)).segments;
	}

	/** Persists a new segment after enforcing per-file, per-user-per-file and per-user-total caps. */
	async create(segment: SegmentSubmission): Promise<"ok" | "limit_reached"> {
		const { danglingKeys, segments } = await this.loadIndexedSegments(segment.mediaFileId);
		if (segments.length >= MAX_SEGMENTS_PER_FILE) return "limit_reached";
		const ownSegments = segments.filter((item) => item.submittedByUserId === segment.submittedByUserId).length;
		if (ownSegments >= MAX_SEGMENTS_PER_USER_PER_FILE) return "limit_reached";

		const key = segmentKeyFor(segment.createdAt, segment.id);
		const userKey = userIndexKey(segment.submittedByUserId);
		const fileKey = fileIndexKey(segment.mediaFileId);
		const dangling = new Set(danglingKeys);
		try {
			await this.host.storage.update(userKey, async (current) => {
				let list = parseKeyList(current);
				if (list.length >= MAX_SEGMENTS_PER_USER_TOTAL) {
					list = await this.sweepDanglingKeys(list);
				}
				if (list.length >= MAX_SEGMENTS_PER_USER_TOTAL) throw new SegmentLimitReached();
				if (!list.includes(key)) list.push(key);
				return list;
			});
			await this.host.storage.set(key, segment);
			await this.host.storage.update(fileKey, (current) => {
				// Rebuild from current state, compacting snapshot dangling keys without dropping concurrent additions.
				const list = parseKeyList(current).filter((currentKey) => !dangling.has(currentKey));
				if (!list.includes(key)) list.push(key);
				return list;
			});
			return "ok";
		} catch (error) {
			await Promise.allSettled([this.removeFromIndex(userKey, key), this.host.storage.delete(key)]);
			if (error instanceof SegmentLimitReached) return "limit_reached";
			throw error;
		}
	}

	async saveSegment(segment: SegmentSubmission): Promise<void> {
		await this.host.storage.set(segmentKeyFor(segment.createdAt, segment.id), segment);
	}

	async removeSegment(segment: SegmentSubmission): Promise<void> {
		const key = segmentKeyFor(segment.createdAt, segment.id);
		await Promise.all([
			this.host.storage.delete(key),
			this.removeFromIndex(fileIndexKey(segment.mediaFileId), key),
			this.removeFromIndex(userIndexKey(segment.submittedByUserId), key),
		]);
	}

	/** Newest-first page of every segment across media files, after migrating any legacy arrays. */
	async adminPage(limit: number, offset: number): Promise<{ segments: SegmentSubmission[]; total: number; hasMore: boolean }> {
		await this.migrateAllLegacy();
		const keys = (await this.host.storage.list(SEGMENT_KEY_PREFIX)).filter((key) => key.startsWith(SEGMENT_KEY_PREFIX));
		const ordered = keys.toReversed();
		const pageKeys = ordered.slice(offset, offset + limit);
		const values = await Promise.all(pageKeys.map((key) => this.host.storage.get(key)));
		const segments = values.filter((value): value is SegmentSubmission => isSegmentSubmission(value));
		return { segments, total: ordered.length, hasMore: offset + pageKeys.length < ordered.length };
	}

	private async loadIndexedSegments(mediaFileId: string): Promise<{ danglingKeys: string[]; segments: SegmentSubmission[] }> {
		await this.migrateLegacy(mediaFileId);
		const keys = parseKeyList(await this.host.storage.get(fileIndexKey(mediaFileId)));
		const values = await Promise.all(keys.map((key) => this.host.storage.get(key)));
		const danglingKeys: string[] = [];
		const segments: SegmentSubmission[] = [];
		for (let index = 0; index < keys.length; index += 1) {
			const key = keys[index];
			const value = values[index];
			if (key === undefined) continue;
			if (isSegmentSubmission(value) && value.mediaFileId === mediaFileId) {
				segments.push(value);
				continue;
			}
			danglingKeys.push(key);
		}
		return { danglingKeys, segments };
	}

	/** Drops author-index keys whose segment is missing or invalid, so they cannot hold the per-user cap forever. */
	private async sweepDanglingKeys(keys: string[]): Promise<string[]> {
		const values = await Promise.all(keys.map((key) => this.host.storage.get(key)));
		return keys.filter((_, index) => isSegmentSubmission(values[index]));
	}

	private async removeFromIndex(indexKey: string, segmentKey: string): Promise<void> {
		await this.host.storage.update(indexKey, (current) => parseKeyList(current).filter((key) => key !== segmentKey));
	}

	private async migrateAllLegacy(): Promise<void> {
		const legacyKeys = await this.host.storage.list(LEGACY_SEGMENT_PREFIX);
		await Promise.all(
			legacyKeys.map(async (legacyKey) => {
				const mediaFileId = legacyKey.slice(LEGACY_SEGMENT_PREFIX.length);
				if (!mediaFileId) return;
				await this.withMediaFileLock(mediaFileId, () => this.migrateLegacy(mediaFileId));
			}),
		);
	}

	private warnLegacyOnce(mediaFileId: string, message: string, meta: Record<string, unknown>): void {
		if (this.warnedLegacyMediaFiles.has(mediaFileId)) return;
		this.warnedLegacyMediaFiles.add(mediaFileId);
		this.host.logger.warn(message, meta);
	}

	private async migrateLegacy(mediaFileId: string): Promise<void> {
		const legacyKey = legacyKeyFor(mediaFileId);
		const stored = await this.host.storage.get(legacyKey);
		if (stored === undefined) return;
		if (!Array.isArray(stored)) {
			this.warnLegacyOnce(mediaFileId, "Keeping invalid legacy segment storage", { mediaFileId });
			return;
		}

		const fileKey = fileIndexKey(mediaFileId);
		const seenKeys = new Set(parseKeyList(await this.host.storage.get(fileKey)));
		const pending: Array<{ key: string; segment: SegmentSubmission }> = [];
		const pendingKeys = new Set<string>();
		// Keys whose segment already lives in the index under this key: migrated by an earlier pass.
		const alreadyIndexedKeys = new Set<string>();
		let complete = true;
		for (const candidate of stored) {
			if (!isSegmentSubmission(candidate) || candidate.mediaFileId !== mediaFileId) {
				complete = false;
				continue;
			}
			const key = segmentKeyFor(candidate.createdAt, candidate.id);
			if (pendingKeys.has(key)) continue;
			if (seenKeys.has(key)) {
				const existing = await this.host.storage.get(key);
				if (isSegmentSubmission(existing) && existing.mediaFileId === mediaFileId) {
					alreadyIndexedKeys.add(key);
					continue;
				}
				pendingKeys.add(key);
				pending.push({ key, segment: candidate });
				continue;
			}
			if (seenKeys.size >= MAX_SEGMENTS_PER_FILE) {
				complete = false;
				continue;
			}
			seenKeys.add(key);
			pendingKeys.add(key);
			pending.push({ key, segment: candidate });
		}

		const acceptedKeys = new Set<string>();
		if (pending.length > 0) {
			const keysByUser = new Map<string, string[]>();
			for (const { key, segment } of pending) {
				const keys = keysByUser.get(segment.submittedByUserId) ?? [];
				keys.push(key);
				keysByUser.set(segment.submittedByUserId, keys);
			}
			await Promise.all(
				[...keysByUser].map(async ([userId, keys]) => {
					await this.host.storage.update(userIndexKey(userId), (current) => {
						const list = parseKeyList(current);
						const seen = new Set(list);
						for (const key of keys) {
							if (seen.has(key)) {
								acceptedKeys.add(key);
								continue;
							}
							if (list.length >= MAX_SEGMENTS_PER_USER_TOTAL) continue;
							seen.add(key);
							list.push(key);
							acceptedKeys.add(key);
						}
						return list;
					});
				}),
			);
			if (acceptedKeys.size < pending.length) complete = false;

			const migrated = pending.filter(({ key }) => acceptedKeys.has(key));
			if (migrated.length > 0) {
				await Promise.all(migrated.map(({ key, segment }) => this.host.storage.set(key, segment)));
				await this.host.storage.update(fileKey, (current) => {
					const list = parseKeyList(current);
					const seen = new Set(list);
					for (const { key } of migrated) {
						if (seen.has(key)) continue;
						seen.add(key);
						list.push(key);
					}
					return list;
				});
			}
		}

		if (!complete) {
			// Rewrite the legacy value to only the entries this pass could not migrate. Keeping the
			// migrated snapshot in it would re-migrate those segments on a later pass, resurrecting
			// ones deleted in the meantime; entries dropped here are already indexed (accepted above
			// or indexed by an earlier pass), so nothing live is lost.
			const retained = stored.filter((candidate) => {
				if (!isSegmentSubmission(candidate) || candidate.mediaFileId !== mediaFileId) return true;
				const key = segmentKeyFor(candidate.createdAt, candidate.id);
				return !(acceptedKeys.has(key) || alreadyIndexedKeys.has(key));
			});
			if (retained.length < stored.length) await this.host.storage.set(legacyKey, retained);
			this.warnLegacyOnce(mediaFileId, "Keeping legacy segments that could not be fully migrated", {
				mediaFileId,
				entries: retained.length,
				migrated: acceptedKeys.size,
			});
			return;
		}
		await this.host.storage.delete(legacyKey);
	}
}
