import type { PluginFetch, PluginHost, ProviderMediaType } from "@reelvault/sdk/plugin";

import type { TrailersConfig } from "../config";
import type { TrailerInfo, TrailersStats } from "../types";
import { TmdbTrailersClient } from "./tmdb-trailers.client";

const COUNTS_KEY = "trailers_counts";
/** Where earlier versions kept every cached trailer id; dropped once the counts are recountable without it. */
const LEGACY_INDEX_KEY = "trailers_index";
/**
 * Title- and tmdb-keyed lookups come from user-controlled query strings, so they are kept in a
 * bounded index (newest first, like the webhooks delivery log): entries past the cap are evicted.
 * Metadata-keyed trailers are counted instead and follow the library's own size.
 */
const LOOKUP_INDEX_KEY = "trailers_lookup_index";
export const MAX_LOOKUP_ENTRIES = 200;
const LOOKUP_KEY_PREFIXES = ["trailer_title_", "trailer_tmdb_"] as const;
/**
 * This plugin's storage-key budget (the host allows 128; keys cached by earlier versions were cut at
 * 100, so that form stays reachable). Longer raw keys keep a hash of the full input instead of
 * colliding after truncation.
 */
const MAX_STORAGE_KEY_LENGTH = 100;

/** How long a title without a trailer is remembered before TMDB is asked again. */
export const NO_TRAILER_TTL_MS = 24 * 60 * 60_000;

interface NoTrailerEntry {
	noTrailer: true;
	checkedAt: string;
}

/**
 * Cached trailers per media type plus their total. Updated on every write, so
 * the stats never scan the cache; `cachedCount` also marks the current shape --
 * counts stored before it existed are recomputed once from the cached records.
 */
export interface TrailerCounts {
	moviesCount: number;
	showsCount: number;
	cachedCount: number;
}

/**
 * The storage key for a cache entry. Keys that fit keep their plain form (so
 * entries cached by earlier versions stay reachable); a longer key is cut to
 * the limit with a short hash of the full unsliced key appended, so two long
 * titles sharing the visible prefix never share one cache entry.
 */
export function toStorageKey(prefix: string, rawKey: string): string {
	const sanitized = rawKey
		.trim()
		.toLowerCase()
		.replace(/[^A-Za-z0-9._-]/g, "_");
	const key = `${prefix}_${sanitized}`;
	if (key.length <= MAX_STORAGE_KEY_LENGTH) return key;

	const hash = shortHash(key);
	return `${key.slice(0, MAX_STORAGE_KEY_LENGTH - hash.length - 1)}_${hash}`;
}

/** FNV-1a over the full key text: 8 hex chars that differ when the truncated tail differs. */
function shortHash(value: string): string {
	let hash = 0x811c9dc5;
	for (let index = 0; index < value.length; index += 1) {
		hash ^= value.charCodeAt(index);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}

	return hash.toString(16).padStart(8, "0");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTrailerInfo(value: unknown): value is TrailerInfo {
	return isRecord(value) && typeof value.trailerKey === "string" && (value.mediaType === "movie" || value.mediaType === "tv_show");
}

function isNoTrailerEntry(value: unknown): value is NoTrailerEntry {
	return isRecord(value) && value.noTrailer === true && typeof value.checkedAt === "string";
}

function isTrailerCounts(value: unknown): value is TrailerCounts {
	return (
		isRecord(value) &&
		typeof value.moviesCount === "number" &&
		typeof value.showsCount === "number" &&
		typeof value.cachedCount === "number"
	);
}

/** A key the bounded lookup index may hold: one of this plugin's title/tmdb cache keys, within the key budget. */
function isLookupKey(value: unknown): value is string {
	return (
		typeof value === "string" && value.length <= MAX_STORAGE_KEY_LENGTH && LOOKUP_KEY_PREFIXES.some((prefix) => value.startsWith(prefix))
	);
}

/** The stored lookup index, ignoring anything that is not one of this plugin's title/tmdb cache keys. */
function lookupIndexKeys(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((key) => isLookupKey(key)) : [];
}

/** True while a remembered "no trailer" answer is younger than NO_TRAILER_TTL_MS. */
export function isFreshNoTrailerEntry(value: unknown, now = Date.now()): boolean {
	if (!isNoTrailerEntry(value)) return false;

	const checkedAt = Date.parse(value.checkedAt);
	return Number.isFinite(checkedAt) && now - checkedAt < NO_TRAILER_TTL_MS;
}

/** The counts with one more cached trailer of the given media type. */
export function countTrailer(counts: TrailerCounts, mediaType: TrailerInfo["mediaType"]): TrailerCounts {
	if (mediaType === "movie") return { ...counts, moviesCount: counts.moviesCount + 1, cachedCount: counts.cachedCount + 1 };
	return { ...counts, showsCount: counts.showsCount + 1, cachedCount: counts.cachedCount + 1 };
}

function firstNonEmpty(...values: Array<string | undefined>): string {
	return values.find((value) => value !== undefined && value !== "") ?? "";
}

interface TrailerQueryOptions {
	tmdbId?: number | undefined;
	title?: string | undefined;
	mediaType?: ProviderMediaType | undefined;
	year?: number | undefined;
}

interface ResolvedTrailerContext {
	title: string | undefined;
	mediaType: ProviderMediaType;
	tmdbId: number | undefined;
	year: number | undefined;
	/** True only when the host actually knows metadataId: a made-up id must not become a cache key. */
	metadataFound: boolean;
}

export class TrailersManager {
	private readonly host: PluginHost;
	private readonly tmdbClient: TmdbTrailersClient;
	/** Serializes writes to one lookup key so a rollback cannot delete another write's indexed value. */
	private readonly lookupKeyLocks = new Map<string, Promise<unknown>>();

	constructor(host: PluginHost, config: TrailersConfig) {
		this.host = host;
		// Outbound TMDB calls go through the host, so the domain allowlist and the SSRF guard apply.
		const fetcher: PluginFetch = (input, init) => host.http.fetch(input, init);
		this.tmdbClient = new TmdbTrailersClient(config.apiKey, config.preferredLanguage, fetcher);
	}

	/**
	 * Retrieves or discovers a trailer for the given metadata item or title/tmdbId.
	 */
	async getTrailer(metadataId?: string, options?: TrailerQueryOptions): Promise<TrailerInfo | null> {
		// 1. Resolve metadata from host if metadataId provided
		const context = await this.resolveContext(metadataId, options);
		// A metadata id the host does not know is no cache key: arbitrary ids would
		// otherwise grow the store one row per request. Title/tmdbId still serve the lookup.
		const resolvedMetadataId = context.metadataFound ? metadataId : undefined;
		if (!(context.title || context.tmdbId || resolvedMetadataId)) {
			return null;
		}

		// 2. Check persistent storage cache
		const cacheKey = this.buildCacheKey(resolvedMetadataId, context.tmdbId, context.title);
		const storedCache = await this.host.storage.get(cacheKey);
		const cached = isTrailerInfo(storedCache) ? storedCache : null;
		if (cached) {
			return cached;
		}

		// A recent "no trailer" answer stands until it expires, so TMDB is not searched again for it.
		// An expired answer is not deleted separately: the discovery below overwrites it under the
		// same key, and the bounded lookup index keeps entries that are never asked for again small.
		if (isFreshNoTrailerEntry(storedCache)) {
			return null;
		}

		// 3. Search TMDB if ID is missing
		const trailer = await this.discoverTrailer(context, resolvedMetadataId, cacheKey);
		return trailer;
	}

	private async discoverTrailer(
		context: ResolvedTrailerContext,
		metadataId: string | undefined,
		cacheKey: string,
	): Promise<TrailerInfo | null> {
		let tmdbId = context.tmdbId;
		let mediaType = context.mediaType;

		if (!tmdbId && context.title) {
			const searchResult = await this.tmdbClient.searchTmdbId(context.title, mediaType, context.year);
			if (searchResult) {
				tmdbId = searchResult.id;
				mediaType = searchResult.mediaType;
			}
		}

		if (!tmdbId) {
			return await this.rememberNoTrailer(cacheKey);
		}

		// 4. Fetch trailer video from TMDB
		const trailerResult = await this.tmdbClient.fetchTrailer(tmdbId, mediaType);
		if (!trailerResult) {
			return await this.rememberNoTrailer(cacheKey);
		}

		const trailerInfo: TrailerInfo = {
			metadataId: metadataId ?? String(tmdbId),
			title: firstNonEmpty(context.title, trailerResult.name, "Zwiastun"),
			mediaType,
			trailerKey: trailerResult.key,
			trailerUrl: `https://www.youtube-nocookie.com/embed/${trailerResult.key}?autoplay=1&rel=0&modestbranding=1`,
			site: "YouTube",
			name: trailerResult.name,
			official: trailerResult.official,
			language: trailerResult.language,
			cachedAt: new Date().toISOString(),
		};

		// 5. Store in persistent storage. Only metadata-keyed trailers are counted
		// in the stats (as before). The increment runs inside the counts key's own
		// serialized update, re-checking this cache key there, so a concurrent
		// discovery cannot lose an increment and a trailer stored by a concurrent
		// discovery is not counted twice. The cache entry is written inside that
		// same update, before the increment, so the re-check observes it. A
		// one-time recount from the cache (counts predating `cachedCount`) runs
		// inside the update too, before the new entry is written, so it never
		// includes the new entry twice.
		// The nested storage calls inside the update below are safe only because
		// the keys they touch (`cacheKey` and the `trailer_meta_` keys the recount
		// lists) are provably distinct from COUNTS_KEY: the host locks per key and
		// is non-reentrant, and the test host's `set` does not take the update lock,
		// so a future same-key nested call would pass tests yet deadlock production.
		if (metadataId) {
			await this.host.storage.update(COUNTS_KEY, async (current) => {
				const counts = isTrailerCounts(current) ? current : await this.recountCounts();
				if (isTrailerInfo(await this.host.storage.get(cacheKey))) return counts;
				await this.host.storage.set(cacheKey, trailerInfo);
				return countTrailer(counts, mediaType);
			});
			await this.sweepLegacyIndex();
		} else {
			await this.writeLookupEntry(cacheKey, trailerInfo);
		}

		return trailerInfo;
	}

	/** Stores the "no trailer" answer with its time, so the lookup is skipped until the entry expires. */
	private async rememberNoTrailer(cacheKey: string): Promise<null> {
		const entry: NoTrailerEntry = { noTrailer: true, checkedAt: new Date().toISOString() };
		if (isLookupKey(cacheKey)) {
			await this.writeLookupEntry(cacheKey, entry);
		} else {
			// Metadata-keyed answers go through the counts update too: a concurrent
			// discovery may have just cached a trailer under this key, which must
			// not be overwritten (the counts would keep counting a trailer that is
			// no longer stored). The nested keys are distinct from COUNTS_KEY.
			await this.host.storage.update(COUNTS_KEY, async (current) => {
				const counts = isTrailerCounts(current) ? current : await this.recountCounts();
				if (isTrailerInfo(await this.host.storage.get(cacheKey))) return counts;
				await this.host.storage.set(cacheKey, entry);
				return counts;
			});
		}

		return null;
	}

	/**
	 * Bounded write for the user-controlled title/tmdb cache: the value is stored
	 * first, then its key moves to the front of the lookup index and entries past
	 * the cap are evicted. Storing before indexing means an evicted key always has
	 * a value behind it -- a delayed write can never outlive its index slot as an
	 * orphan. Best-effort like the webhooks delivery log: a cache failure is logged
	 * (and a stored value the index could not take is removed again) while the
	 * trailer response still succeeds.
	 */
	private async writeLookupEntry(cacheKey: string, value: TrailerInfo | NoTrailerEntry): Promise<void> {
		await this.withLookupKeyLock(cacheKey, async () => {
			let stored = false;
			try {
				await this.host.storage.set(cacheKey, value);
				stored = true;
				const existing = await this.readLookupIndex();
				let evicted: string[] = [];
				await this.host.storage.update(LOOKUP_INDEX_KEY, (storedIndex) => {
					const indexed = lookupIndexKeys(storedIndex);
					const current = indexed.length > 0 ? indexed : existing;
					const combined = [cacheKey, ...current.filter((key) => key !== cacheKey)];
					evicted = combined.slice(MAX_LOOKUP_ENTRIES);
					return combined.slice(0, MAX_LOOKUP_ENTRIES);
				});
				// Evicted keys are cleanup only: an orphan stays invisible once it left the index.
				await Promise.allSettled(evicted.map((key) => this.host.storage.delete(key)));
			} catch (error) {
				// Do not leave a value behind that the index does not know about; the
				// per-key lock means no concurrent write of this key can index it in between.
				if (stored) await this.removeUnindexedEntry(cacheKey);
				this.host.logger.warn("Failed to store the trailer lookup cache entry", {
					cacheKey,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		});
	}

	private async withLookupKeyLock<T>(cacheKey: string, operation: () => Promise<T>): Promise<T> {
		const previous = this.lookupKeyLocks.get(cacheKey) ?? Promise.resolve();
		const run = (async (): Promise<T> => {
			try {
				await previous;
			} catch {
				// A failed predecessor must not block queued operations.
			}
			return await operation();
		})();
		this.lookupKeyLocks.set(cacheKey, run);
		try {
			return await run;
		} finally {
			if (this.lookupKeyLocks.get(cacheKey) === run) this.lookupKeyLocks.delete(cacheKey);
		}
	}

	private async removeUnindexedEntry(cacheKey: string): Promise<void> {
		try {
			if (lookupIndexKeys(await this.host.storage.get(LOOKUP_INDEX_KEY)).includes(cacheKey)) return;
			await this.host.storage.delete(cacheKey);
		} catch (error) {
			this.host.logger.warn("Failed to roll back the trailer lookup cache entry", {
				cacheKey,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/**
	 * The lookup index. An absent, empty or invalid index says nothing about the
	 * entries cached by earlier versions (or left by an evicted key), so the keys
	 * that are actually stored are adopted, newest first and bounded by the cap.
	 * Values whose shape cannot be served and entries past the cap are deleted
	 * instead of being left as unreachable orphans in storage; the following
	 * update persists the adopted list.
	 */
	private async readLookupIndex(): Promise<string[]> {
		const stored = await this.host.storage.get(LOOKUP_INDEX_KEY);
		const indexed = lookupIndexKeys(stored);
		if (indexed.length > 0) return indexed;

		const listed = await Promise.all(LOOKUP_KEY_PREFIXES.map((prefix) => this.host.storage.list(prefix)));
		const keys = [...new Set(listed.flat())].filter((key) => isLookupKey(key));
		if (keys.length === 0) return [];

		const values = await Promise.all(keys.map((key) => this.host.storage.get(key)));
		const candidates: Array<{ key: string; time: number }> = [];
		const rejected: string[] = [];
		for (const [index, key] of keys.entries()) {
			const value = values[index];
			if (value === undefined) continue;
			if (!(isTrailerInfo(value) || isNoTrailerEntry(value))) {
				rejected.push(key);
				continue;
			}
			const rawTime = "noTrailer" in value ? value.checkedAt : value.cachedAt;
			const parsedTime = typeof rawTime === "string" ? Date.parse(rawTime) : Number.NaN;
			candidates.push({ key, time: Number.isFinite(parsedTime) ? parsedTime : Number.NEGATIVE_INFINITY });
		}
		candidates.sort((left, right) => {
			if (left.time !== right.time) return left.time > right.time ? -1 : 1;
			return left.key.localeCompare(right.key);
		});
		const adopted = candidates.slice(0, MAX_LOOKUP_ENTRIES);
		rejected.push(...candidates.slice(MAX_LOOKUP_ENTRIES).map((entry) => entry.key));
		if (rejected.length > 0) {
			await Promise.allSettled(rejected.map((key) => this.host.storage.delete(key)));
		}

		return adopted.map((entry) => entry.key);
	}

	private async resolveContext(metadataId: string | undefined, options?: TrailerQueryOptions): Promise<ResolvedTrailerContext> {
		let title = options?.title?.trim();
		let mediaType: ProviderMediaType = options?.mediaType === "tv_show" ? "tv_show" : "movie";
		let tmdbId = options?.tmdbId;
		let year = options?.year;
		let metadataFound = false;

		if (metadataId) {
			try {
				const metadata = await this.host.metadata.get(metadataId);
				if (metadata) {
					metadataFound = true;
					title = metadata.title || title;
					mediaType = metadata.type === "tv_show" ? "tv_show" : "movie";
					if (metadata.releaseDate) {
						const parsedYear = new Date(metadata.releaseDate).getFullYear();
						if (!Number.isNaN(parsedYear)) year = parsedYear;
					}
					if (!tmdbId) {
						const tmdbExt = metadata.externalIds.find((e) => e.providerId === "tmdb");
						if (tmdbExt?.externalId) {
							const parsed = Number(tmdbExt.externalId);
							if (!Number.isNaN(parsed)) tmdbId = parsed;
						}
					}
				}
			} catch (err) {
				this.host.logger.warn("Failed to query host.metadata.get for trailer discovery", {
					metadataId,
					err: err instanceof Error ? err.message : String(err),
				});
			}
		}

		return { title, mediaType, tmdbId, year, metadataFound };
	}

	private buildCacheKey(metadataId: string | undefined, tmdbId: number | undefined, title: string | undefined): string {
		if (metadataId) return toStorageKey("trailer_meta", metadataId);
		if (tmdbId) return toStorageKey("trailer_tmdb", String(tmdbId));
		return toStorageKey("trailer_title", title ?? "");
	}

	/**
	 * Returns statistics of cached trailers.
	 */
	async getStats(): Promise<TrailersStats> {
		const counts = await this.readCounts();

		return {
			cachedCount: counts.cachedCount,
			moviesCount: counts.moviesCount,
			showsCount: counts.showsCount,
		};
	}

	/**
	 * The stored counts. When they are missing or predate `cachedCount` (trailers
	 * cached by earlier versions), they are counted once from the cached records
	 * -- listed by key prefix, so no single stored value grows with the cache --
	 * and stored. Remembered "no trailer" answers under the same prefix are not
	 * trailers and do not count.
	 */
	private async readCounts(): Promise<TrailerCounts> {
		const stored = await this.host.storage.get(COUNTS_KEY);
		if (isTrailerCounts(stored)) {
			await this.sweepLegacyIndex();
			return stored;
		}

		const counts = await this.recountCounts();
		// Written through the counts key's serialized update so a concurrent
		// discovery's increment is never overwritten by this recount.
		const updated = await this.host.storage.update(COUNTS_KEY, (current) => (isTrailerCounts(current) ? current : counts));
		await this.sweepLegacyIndex();
		return isTrailerCounts(updated) ? updated : counts;
	}

	/** Counts every cached metadata trailer from its record, without writing the result. */
	private async recountCounts(): Promise<TrailerCounts> {
		let counts: TrailerCounts = { moviesCount: 0, showsCount: 0, cachedCount: 0 };
		for (const key of await this.host.storage.list("trailer_meta_")) {
			const item = await this.host.storage.get(key);
			if (isTrailerInfo(item)) counts = countTrailer(counts, item.mediaType);
		}
		return counts;
	}

	/** Drops the pre-counts index whenever it is still around; one existence check, then nothing. */
	private async sweepLegacyIndex(): Promise<void> {
		if ((await this.host.storage.get(LEGACY_INDEX_KEY)) !== undefined) {
			await this.host.storage.delete(LEGACY_INDEX_KEY);
		}
	}
}
