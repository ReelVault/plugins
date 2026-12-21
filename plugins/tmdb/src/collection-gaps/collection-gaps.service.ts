import type { MetadataAvailability, PluginHost } from "@reelvault/sdk/plugin";

import type { CachedCollection, CollectionGapsResponse, CollectionPart, PartStatus, TmdbCollectionPart } from "./collection-gaps.types";
import { isTmdbCollection, TmdbCollectionsClient } from "./tmdb-collections.client";

const MS_PER_HOUR = 3_600_000;
// Storage keys only allow letters, digits, dot, underscore and dash.
const CACHE_PREFIX = "collection-gaps.collection";
/** Most collections kept in persistent storage (one key per language + collection); oldest are evicted past this. */
export const MAX_CACHED_COLLECTIONS = 100;

/** The TMDB settings the collection lookups use, read from the plugin config. */
export interface CollectionGapsConfig {
	apiKey: string;
	language: string;
	cacheHours: number;
}

interface LoadedCollection {
	entry: CachedCollection;
	cached: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validates the persistent cache entry before any field is trusted. */
export function isCachedCollection(value: unknown): value is CachedCollection {
	return isRecord(value) && typeof value.fetchedAt === "number" && Number.isFinite(value.fetchedAt) && isTmdbCollection(value.collection);
}

export function isFreshCachedCollection(value: unknown, cacheHours: number, now = Date.now()): value is CachedCollection {
	if (!isCachedCollection(value) || cacheHours <= 0) return false;
	return now - value.fetchedAt < cacheHours * MS_PER_HOUR;
}

function partStatus(row: MetadataAvailability | undefined): PartStatus {
	if (row === undefined) return "missing";
	if (row.hasFiles) return "owned";
	return "no-file";
}

/**
 * Maps TMDB parts to library status. When several rows share a TMDB id, a row
 * with files wins; otherwise the first row is used.
 */
export function resolvePartStatuses(parts: readonly TmdbCollectionPart[], availability: readonly MetadataAvailability[]): CollectionPart[] {
	const byExternalId = new Map<string, MetadataAvailability>();
	for (const row of availability) {
		const current = byExternalId.get(row.externalId);
		if (current === undefined || (row.hasFiles && !current.hasFiles)) {
			byExternalId.set(row.externalId, row);
		}
	}

	return parts.map((part) => {
		const row = byExternalId.get(String(part.tmdbId));
		return {
			...part,
			status: partStatus(row),
			metadataId: row?.metadataId ?? null,
			localTitle: row?.title ?? null,
		};
	});
}

export class CollectionGapsService {
	private readonly host: PluginHost;
	private readonly language: string;
	private readonly cacheHours: number;
	private readonly client: TmdbCollectionsClient;
	private readonly inflight = new Map<string, Promise<CachedCollection>>();

	constructor(host: PluginHost, config: CollectionGapsConfig) {
		this.host = host;
		this.language = typeof config.language === "string" && config.language !== "" ? config.language : "en-US";
		this.cacheHours = typeof config.cacheHours === "number" && Number.isFinite(config.cacheHours) ? config.cacheHours : 12;
		const apiKey = typeof config.apiKey === "string" ? config.apiKey.trim() : "";
		this.client = new TmdbCollectionsClient(apiKey, this.language, (input, init) => host.http.fetch(input, init));
	}

	async getGaps(tmdbId: number, refresh: boolean): Promise<CollectionGapsResponse> {
		const language = this.language.replace(/[^A-Za-z0-9._-]/g, "_");
		const key = `${CACHE_PREFIX}.${language}.${tmdbId}`;
		const loaded = await this.loadCollection(key, tmdbId, refresh);
		const parts = await this.withAvailability(loaded.entry.collection.parts);
		const ownedCount = parts.filter((part) => part.status === "owned").length;
		const partCount = parts.length;
		const missingCount = partCount - ownedCount;

		return {
			collection: {
				tmdbId: loaded.entry.collection.tmdbId,
				name: loaded.entry.collection.name,
				overview: loaded.entry.collection.overview,
				posterUrl: loaded.entry.collection.posterUrl,
				backdropUrl: loaded.entry.collection.backdropUrl,
				partCount,
				ownedCount,
				missingCount,
				incomplete: missingCount > 0,
				fetchedAt: new Date(loaded.entry.fetchedAt).toISOString(),
				cached: loaded.cached,
			},
			parts,
		};
	}

	private async loadCollection(key: string, tmdbId: number, refresh: boolean): Promise<LoadedCollection> {
		if (!refresh) {
			const stored = await this.readCache(key);
			if (isFreshCachedCollection(stored, this.cacheHours)) return { entry: stored, cached: true };
		}

		const pending = this.inflight.get(key);
		if (pending !== undefined) return { entry: await pending, cached: false };

		const task = this.fetchAndCache(key, tmdbId);
		this.inflight.set(key, task);
		try {
			return { entry: await task, cached: false };
		} finally {
			this.inflight.delete(key);
		}
	}

	private async fetchAndCache(key: string, tmdbId: number): Promise<CachedCollection> {
		const collection = await this.client.fetchCollection(tmdbId);
		const entry: CachedCollection = { fetchedAt: Date.now(), collection };
		await this.writeCache(key, entry);
		return entry;
	}

	private async readCache(key: string): Promise<unknown> {
		try {
			return await this.host.storage.get(key);
		} catch (error) {
			this.host.logger.warn("Collection Gaps: cache read failed", { key, error });
			return undefined;
		}
	}

	private async writeCache(key: string, entry: CachedCollection): Promise<void> {
		try {
			await this.host.storage.set(key, entry);
		} catch (error) {
			this.host.logger.warn("Collection Gaps: cache write failed", { key, error });
			return;
		}
		await this.trimCache();
	}

	/**
	 * Bounds the persistent cache: past MAX_CACHED_COLLECTIONS, the oldest entries
	 * (by fetch time; unreadable ones first) are evicted. Runs on writes only, and
	 * only reads every entry when the bound is actually exceeded.
	 */
	private async trimCache(): Promise<void> {
		try {
			const keys = await this.host.storage.list(CACHE_PREFIX);
			if (keys.length <= MAX_CACHED_COLLECTIONS) return;

			const stamped: Array<{ key: string; fetchedAt: number }> = [];
			for (const candidate of keys) {
				const value: unknown = await this.host.storage.get(candidate);
				const fetchedAt = isRecord(value) && typeof value.fetchedAt === "number" && Number.isFinite(value.fetchedAt) ? value.fetchedAt : -1;
				stamped.push({ key: candidate, fetchedAt });
			}
			stamped.sort((a, b) => a.fetchedAt - b.fetchedAt);
			for (const { key: evicted } of stamped.slice(0, keys.length - MAX_CACHED_COLLECTIONS)) {
				await this.host.storage.delete(evicted);
			}
		} catch (error) {
			this.host.logger.warn("Collection Gaps: cache trim failed", { error });
		}
	}

	private async withAvailability(parts: readonly TmdbCollectionPart[]): Promise<CollectionPart[]> {
		const ids = [...new Set(parts.map((part) => String(part.tmdbId)))];
		if (ids.length === 0) return [];

		const rows = await this.host.metadata.findManyByExternalIds("tmdb", ids, "movie");

		return resolvePartStatuses(parts, rows);
	}
}
