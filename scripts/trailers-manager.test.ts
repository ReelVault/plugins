import { describe, expect, spyOn, test } from "bun:test";

import type { MetadataItem } from "@reelvault/sdk/common";
import type { ProviderMediaType } from "@reelvault/sdk/plugin";
import { createPluginTestHost } from "@reelvault/sdk/testing";

import plugin from "../plugins/trailers/index";
import { MAX_LOOKUP_ENTRIES, NO_TRAILER_TTL_MS, toStorageKey, TrailersManager } from "../plugins/trailers/src/trailers-manager";

type Config = ConstructorParameters<typeof TrailersManager>[1];
type Host = Parameters<NonNullable<typeof plugin.setup>>[0];

const VIDEO = {
	id: "v1",
	iso_639_1: "en",
	iso_3166_1: "US",
	key: "abc123",
	name: "Official Trailer",
	site: "YouTube",
	size: 1080,
	type: "Trailer",
	official: true,
	published_at: "2020-01-01T00:00:00.000Z",
};

/** Library titles and their TMDB ids. */
const TITLES: Record<string, { type: ProviderMediaType; tmdbId: string }> = {
	"meta-1": { type: "movie", tmdbId: "62" },
	"meta-2": { type: "movie", tmdbId: "99" },
	"meta-3": { type: "movie", tmdbId: "7" },
};

/** TMDB video paths that have a trailer; every other path answers with an empty video list. */
const TRAILER_PATHS = new Set(["/3/movie/62/videos", "/3/movie/7/videos"]);

function metadataFor(id: string): MetadataItem | null {
	const title = TITLES[id];
	if (!title) return null;

	return {
		id,
		title: id,
		type: title.type,
		releaseDate: "1979-05-25",
		externalIds: [{ providerId: "tmdb", entityType: title.type, externalId: title.tmdbId }],
	};
}

/** Answers a TMDB request locally and records the path that was asked for. */
function tmdbResponse(input: string, requested: string[]): Response {
	const url = new URL(input);
	requested.push(url.pathname);

	const results = TRAILER_PATHS.has(url.pathname) ? [VIDEO] : [];
	return new Response(JSON.stringify({ results }), { headers: { "content-type": "application/json" } });
}

async function createManager(storage: Record<string, unknown> = {}, requested: string[] = []) {
	const config: Config = { apiKey: "test-key", preferredLanguage: "en-US" };
	const host = createPluginTestHost({ config });
	// The SDK test host's default fetch is a stub; inject a local TMDB responder.
	Object.assign(host.http, { fetch: (input: string | URL) => tmdbResponse(String(input), requested) });
	for (const id of Object.keys(TITLES)) {
		const metadata = metadataFor(id);
		if (metadata) host.setMetadataItem(metadata);
	}
	for (const [key, value] of Object.entries(storage)) {
		await host.storage.set(key, value);
	}
	const manager = new TrailersManager(host, config);
	return { manager, requested, host };
}

describe("trailers manager", () => {
	test("a discovered trailer is fetched through the host HTTP capability and counted", async () => {
		const { manager, requested } = await createManager();

		const trailer = await manager.getTrailer("meta-1");

		expect(trailer?.trailerKey).toBe("abc123");
		expect(requested).toEqual(["/3/movie/62/videos"]);
		expect(await manager.getStats()).toEqual({ cachedCount: 1, moviesCount: 1, showsCount: 0 });
	});

	test("a title without a trailer is remembered and not looked up again while the entry is fresh", async () => {
		const { manager, requested } = await createManager();

		expect(await manager.getTrailer("meta-2")).toBeNull();
		expect(await manager.getTrailer("meta-2")).toBeNull();

		expect(requested).toEqual(["/3/movie/99/videos"]);
	});

	test("trailers cached before the counts existed are counted once, then kept up to date", async () => {
		const { manager, requested } = await createManager({
			"trailer_meta_meta-a": { metadataId: "meta-a", mediaType: "movie", trailerKey: "k1" },
			"trailer_meta_meta-b": { metadataId: "meta-b", mediaType: "tv_show", trailerKey: "k2" },
			// A remembered "no trailer" answer is not a cached trailer and never counts.
			"trailer_meta_meta-c": { noTrailer: true, checkedAt: new Date().toISOString() },
		});

		expect(await manager.getStats()).toEqual({ cachedCount: 2, moviesCount: 1, showsCount: 1 });

		await manager.getTrailer("meta-3");

		expect(await manager.getStats()).toEqual({ cachedCount: 3, moviesCount: 2, showsCount: 1 });
		expect(requested).toEqual(["/3/movie/7/videos"]);
	});

	test("a recount drops the legacy trailers index", async () => {
		const { manager, host } = await createManager({
			trailers_index: ["meta-a"],
			"trailer_meta_meta-a": { metadataId: "meta-a", mediaType: "movie", trailerKey: "k1" },
		});

		expect(await manager.getStats()).toEqual({ cachedCount: 1, moviesCount: 1, showsCount: 0 });
		expect(await host.storage.get("trailers_index")).toBeUndefined();
	});

	test("valid stored counts still sweep the legacy trailers index", async () => {
		const { manager, host } = await createManager({
			trailers_counts: { moviesCount: 1, showsCount: 0, cachedCount: 1 },
			trailers_index: ["meta-a"],
			"trailer_meta_meta-a": { metadataId: "meta-a", mediaType: "movie", trailerKey: "k1" },
		});

		expect(await manager.getStats()).toEqual({ cachedCount: 1, moviesCount: 1, showsCount: 0 });
		expect(await host.storage.get("trailers_index")).toBeUndefined();
	});

	test("stats stay correct past the number of trailers that overflowed the old single index value", async () => {
		const seeded: Record<string, unknown> = {};
		for (let index = 0; index < 2_000; index += 1) {
			seeded[`trailer_meta_meta-${index}`] = { metadataId: `meta-${index}`, mediaType: "movie", trailerKey: `k${index}` };
		}
		const { manager, host } = await createManager(seeded);

		const stats = await manager.getStats();
		expect(stats).toEqual({ cachedCount: 2_000, moviesCount: 2_000, showsCount: 0 });

		// A newly discovered trailer increments the totals without any growing index value.
		await host.storage.delete("trailer_meta_meta-3");
		await manager.getTrailer("meta-3");
		expect(await manager.getStats()).toEqual({ cachedCount: 2_001, moviesCount: 2_001, showsCount: 0 });
	});

	test("concurrent discoveries of different trailers each count once", async () => {
		const { manager } = await createManager();

		const [first, second] = await Promise.all([manager.getTrailer("meta-1"), manager.getTrailer("meta-3")]);

		expect(first?.trailerKey).toBe("abc123");
		expect(second?.trailerKey).toBe("abc123");
		expect(await manager.getStats()).toEqual({ cachedCount: 2, moviesCount: 2, showsCount: 0 });
	});

	test("concurrent discoveries of the same trailer count it once", async () => {
		const { manager } = await createManager();

		await Promise.all([manager.getTrailer("meta-1"), manager.getTrailer("meta-1")]);

		expect(await manager.getStats()).toEqual({ cachedCount: 1, moviesCount: 1, showsCount: 0 });
	});

	test("a discovery drops the legacy trailers index", async () => {
		const { manager, host } = await createManager({
			trailers_index: ["meta-a"],
		});

		await manager.getTrailer("meta-3");

		expect(await host.storage.get("trailers_index")).toBeUndefined();
		expect(await manager.getStats()).toEqual({ cachedCount: 1, moviesCount: 1, showsCount: 0 });
	});

	test("long titles that share the truncated key prefix get different cache keys", async () => {
		const sharedPrefix = "a".repeat(90);
		const firstTitle = `${sharedPrefix} first ending`;
		const secondTitle = `${sharedPrefix} second ending`;

		expect(toStorageKey("trailer_title", firstTitle)).not.toBe(toStorageKey("trailer_title", secondTitle));
		expect(toStorageKey("trailer_title", firstTitle)).toBe(toStorageKey("trailer_title", firstTitle));
		expect(toStorageKey("trailer_title", firstTitle).length).toBeLessThanOrEqual(100);
		// Keys that fit were never truncated and keep their existing form.
		expect(toStorageKey("trailer_meta", "meta-1")).toBe("trailer_meta_meta-1");

		const { manager, requested, host } = await createManager();
		expect(await manager.getTrailer(undefined, { title: firstTitle })).toBeNull();
		expect(await manager.getTrailer(undefined, { title: secondTitle })).toBeNull();

		// Each distinct title was searched (primary + fallback) and remembered
		// under its own key instead of sharing one truncated entry.
		expect(requested.filter((path) => path.startsWith("/3/search/"))).toHaveLength(4);
		expect(await host.storage.list("trailer_title_")).toHaveLength(2);
	});

	test("caps the title/tmdb lookup cache", async () => {
		const { manager, host } = await createManager();
		for (let index = 0; index < MAX_LOOKUP_ENTRIES + 2; index += 1) {
			await manager.getTrailer(undefined, { title: `lookup title ${index}` });
		}

		expect(await host.storage.list("trailer_title_")).toHaveLength(MAX_LOOKUP_ENTRIES);
		expect(await host.storage.get("trailers_lookup_index")).toHaveLength(MAX_LOOKUP_ENTRIES);
	});

	test("evicts the oldest lookup entries first", async () => {
		const { manager, host } = await createManager();
		const titles = Array.from({ length: MAX_LOOKUP_ENTRIES + 2 }, (_, index) => `ordered title ${index}`);
		for (const title of titles) await manager.getTrailer(undefined, { title });

		const keys = titles.map((title) => toStorageKey("trailer_title", title));
		expect(await host.storage.get(keys[0] ?? "")).toBeUndefined();
		expect(await host.storage.get(keys[1] ?? "")).toBeUndefined();
		expect(await host.storage.get(keys[2] ?? "")).toBeDefined();
		expect(await host.storage.get(keys.at(-1) ?? "")).toBeDefined();
	});

	test("an expired no-trailer answer is looked up again and refreshed", async () => {
		const title = "expired title";
		const cacheKey = toStorageKey("trailer_title", title);
		const expired = { noTrailer: true, checkedAt: new Date(Date.now() - NO_TRAILER_TTL_MS - 1).toISOString() };
		const { manager, host } = await createManager({ [cacheKey]: expired });

		expect(await manager.getTrailer(undefined, { title })).toBeNull();

		// The lookup ran again and replaced the expired answer under the same key.
		const stored: unknown = await host.storage.get(cacheKey);
		expect(stored).toMatchObject({ noTrailer: true });
		expect((stored as { checkedAt: string }).checkedAt).not.toBe(expired.checkedAt);
	});

	test("adopts stored lookup entries when the index is missing, empty or invalid", async () => {
		const oldKeys = ["adopted a", "adopted b", "adopted c"].map((title) => toStorageKey("trailer_title", title));
		const seeded: Record<string, unknown> = {};
		for (const key of oldKeys) seeded[key] = { noTrailer: true, checkedAt: new Date().toISOString() };
		const freshKey = toStorageKey("trailer_title", "fresh title");

		for (const index of [undefined, [], ["not-a-lookup-key"]]) {
			const { manager, host } = await createManager(index === undefined ? seeded : { ...seeded, trailers_lookup_index: index });
			await manager.getTrailer(undefined, { title: "fresh title" });

			const indexed = (await host.storage.get("trailers_lookup_index")) as string[];
			expect(indexed).toContain(freshKey);
			for (const key of oldKeys) expect(indexed).toContain(key);
		}
	});

	test("adoption keeps the newest lookup entries and deletes rejected over-cap or invalid keys", async () => {
		const seeded: Record<string, unknown> = {};
		const keys: string[] = [];
		for (let index = 0; index < MAX_LOOKUP_ENTRIES + 2; index += 1) {
			const key = toStorageKey("trailer_title", `legacy title ${index}`);
			keys.push(key);
			seeded[key] = { noTrailer: true, checkedAt: new Date(Date.UTC(2020, 0, 1) + index * 60_000).toISOString() };
		}
		const corruptKey = toStorageKey("trailer_tmdb", "corrupt");
		seeded[corruptKey] = { unexpected: true };
		const { manager, host } = await createManager(seeded);
		const freshKey = toStorageKey("trailer_title", "fresh title");

		await manager.getTrailer(undefined, { title: "fresh title" });

		const indexed = (await host.storage.get("trailers_lookup_index")) as string[];
		expect(indexed).toHaveLength(MAX_LOOKUP_ENTRIES);
		expect(indexed[0]).toBe(freshKey);
		// Newest legacy entries survive in recency order; the oldest entries past the cap are removed.
		expect(indexed[1]).toBe(keys.at(-1) ?? "");
		expect(indexed[2]).toBe(keys.at(-2) ?? "");
		expect(await host.storage.get(corruptKey)).toBeUndefined();
		expect(await host.storage.get(keys[0] ?? "")).toBeUndefined();
		expect(await host.storage.get(keys[1] ?? "")).toBeUndefined();
		expect(await host.storage.get(keys[2] ?? "")).toBeUndefined();
		expect(await host.storage.get(keys[3] ?? "")).toBeDefined();
		expect(await host.storage.list("trailer_title_")).toHaveLength(MAX_LOOKUP_ENTRIES);
	});

	test("a failed lookup cache write is logged and does not fail the response", async () => {
		const { manager, host } = await createManager();
		const cacheKey = toStorageKey("trailer_title", "unwritable title");
		const warn = spyOn(host.logger, "warn");
		const originalSet = host.storage.set.bind(host.storage);
		host.storage.set = (key, value) => {
			if (key === cacheKey) return Promise.reject(new Error("injected storage failure"));
			return originalSet(key, value);
		};

		expect(await manager.getTrailer(undefined, { title: "unwritable title" })).toBeNull();

		expect(warn).toHaveBeenCalledWith("Failed to store the trailer lookup cache entry", expect.objectContaining({ cacheKey }));
		host.storage.set = originalSet;
		expect(await host.storage.get(cacheKey)).toBeUndefined();
	});

	test("a failed lookup index write rolls back the stored value", async () => {
		const { manager, host } = await createManager();
		const cacheKey = toStorageKey("trailer_title", "rollback title");
		const warn = spyOn(host.logger, "warn");
		const originalUpdate = host.storage.update.bind(host.storage);
		host.storage.update = (key, updater) => {
			if (key === "trailers_lookup_index") return Promise.reject(new Error("injected index failure"));
			return originalUpdate(key, updater);
		};

		expect(await manager.getTrailer(undefined, { title: "rollback title" })).toBeNull();
		host.storage.update = originalUpdate;

		expect(warn).toHaveBeenCalledWith("Failed to store the trailer lookup cache entry", expect.objectContaining({ cacheKey }));
		expect(await host.storage.get(cacheKey)).toBeUndefined();
	});

	test("a lookup cache write of the same key waits for an earlier write that is rolling back", async () => {
		const { manager, host } = await createManager();
		const title = "rolling back title";
		const cacheKey = toStorageKey("trailer_title", title);
		const originalUpdate = host.storage.update.bind(host.storage);
		const originalSet = host.storage.set.bind(host.storage);
		const originalGet = host.storage.get.bind(host.storage);
		const gate = Promise.withResolvers<void>();
		const reached = Promise.withResolvers<void>();
		let firstFinished = false;
		let setCalls = 0;
		let hideCachedValue = false;
		let secondStoredBeforeRollbackFinished = false;
		host.storage.update = async (key, updater) => {
			if (key === "trailers_lookup_index" && !firstFinished) {
				reached.resolve();
				await gate.promise;
				firstFinished = true;
				throw new Error("injected index failure");
			}
			return originalUpdate(key, updater);
		};
		host.storage.set = (key, value) => {
			if (key === cacheKey) {
				setCalls += 1;
				if (setCalls > 1 && !firstFinished) secondStoredBeforeRollbackFinished = true;
			}
			return originalSet(key, value);
		};
		host.storage.get = (key) => (key === cacheKey && hideCachedValue ? Promise.resolve(undefined) : originalGet(key));

		const first = manager.getTrailer(undefined, { title });
		await reached.promise;
		// The second lookup misses the cache while the first write is still in flight.
		hideCachedValue = true;
		const second = manager.getTrailer(undefined, { title });
		await Bun.sleep(20);
		expect(secondStoredBeforeRollbackFinished).toBe(false);
		gate.resolve();

		expect(await first).toBeNull();
		expect(await second).toBeNull();
		host.storage.update = originalUpdate;
		host.storage.set = originalSet;
		host.storage.get = originalGet;

		expect(secondStoredBeforeRollbackFinished).toBe(false);
		expect(await host.storage.get(cacheKey)).toBeDefined();
		const indexed = (await host.storage.get("trailers_lookup_index")) as string[];
		expect(indexed).toContain(cacheKey);
	});

	test("a delayed lookup write cannot outlive its index slot", async () => {
		const { manager, host } = await createManager();
		const delayedKey = toStorageKey("trailer_title", "delayed title");
		const originalSet = host.storage.set.bind(host.storage);
		const gate = Promise.withResolvers<void>();
		const reached = Promise.withResolvers<void>();
		host.storage.set = async (key, value) => {
			if (key === delayedKey) {
				reached.resolve();
				await gate.promise;
			}
			return originalSet(key, value);
		};

		const delayed = manager.getTrailer(undefined, { title: "delayed title" });
		await reached.promise;
		// Overflow the cache while the delayed value is not yet written; its key is
		// not indexed yet, so it cannot be evicted before the value exists.
		for (let index = 0; index < MAX_LOOKUP_ENTRIES + 1; index += 1) {
			await manager.getTrailer(undefined, { title: `racing title ${index}` });
		}
		gate.resolve();
		expect(await delayed).toBeNull();
		host.storage.set = originalSet;

		const values = await host.storage.list("trailer_title_");
		const indexed = (await host.storage.get("trailers_lookup_index")) as string[];
		expect(values).toHaveLength(MAX_LOOKUP_ENTRIES);
		expect(indexed).toHaveLength(MAX_LOOKUP_ENTRIES);
		// No value exists that the index does not know about (the orphan race).
		expect(new Set(values)).toEqual(new Set(indexed));
	});

	test("a metadata id the host does not know is not used as a cache key", async () => {
		const { manager, host } = await createManager();
		for (let index = 0; index < 300; index += 1) {
			expect(await manager.getTrailer(`unknown-${index}`)).toBeNull();
		}

		expect(await host.storage.list("trailer_meta_")).toEqual([]);
		expect(await manager.getStats()).toEqual({ cachedCount: 0, moviesCount: 0, showsCount: 0 });

		// With a title the lookup still runs, under the bounded title key instead.
		await manager.getTrailer("unknown-1", { title: "Real title" });
		expect(await host.storage.list("trailer_meta_")).toEqual([]);
		expect(await host.storage.get(toStorageKey("trailer_title", "Real title"))).toBeDefined();
	});

	test("a no-trailer answer never overwrites a trailer cached concurrently", async () => {
		const { manager, host } = await createManager();
		const cacheKey = "trailer_meta_meta-2";
		const cachedTrailer = { metadataId: "meta-2", mediaType: "movie", trailerKey: "k1" };
		await host.storage.set(cacheKey, cachedTrailer);
		await host.storage.set("trailers_counts", { moviesCount: 1, showsCount: 0, cachedCount: 1 });

		// The first cache read misses (the race), the counts update's re-check sees the trailer.
		const originalGet = host.storage.get.bind(host.storage);
		let firstRead = true;
		host.storage.get = (key: string) => {
			if (key === cacheKey && firstRead) {
				firstRead = false;
				return Promise.resolve(undefined);
			}
			return originalGet(key);
		};

		expect(await manager.getTrailer("meta-2")).toBeNull();
		host.storage.get = originalGet;

		expect(await host.storage.get(cacheKey)).toEqual(cachedTrailer);
		expect(await manager.getStats()).toEqual({ cachedCount: 1, moviesCount: 1, showsCount: 0 });
	});

	test("the route schema bounds every user-controlled query string", async () => {
		const config: Config = { apiKey: "test-key", preferredLanguage: "en-US" };
		const host = createPluginTestHost({
			capabilities: {
				declared: ["httpRoute", "storage", "httpFetch", "metadataRead"],
				granted: ["httpRoute", "storage", "httpFetch", "metadataRead"],
			},
			config,
		});
		Object.assign(host.http, { fetch: (input: string | URL) => tmdbResponse(String(input), []) });
		await plugin.setup(host as unknown as Host);
		const user = { id: "alice", role: "user", profileId: "alice-profile" };

		const oversized: Array<Record<string, string>> = [
			{ metadataId: "x".repeat(257) },
			{ title: "x".repeat(501) },
			{ tmdbId: "1".repeat(33) },
			{ year: "2".repeat(9) },
		];
		for (const query of oversized) {
			await expect(host.callRoute("GET", "/trailer", { user, query })).rejects.toMatchObject({
				code: "plugin.route_request_invalid",
			});
		}

		// At the cap the request reaches the handler instead of being rejected by the schema.
		const accepted = await host.callRoute("GET", "/trailer", { user, query: { title: "x".repeat(500) } });
		expect(accepted.status).toBe(200);
	});
});
