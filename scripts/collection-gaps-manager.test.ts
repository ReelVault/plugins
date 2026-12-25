import { describe, expect, test } from "bun:test";

import type { MetadataAvailability } from "@reelvault/sdk/plugin";
import { createPluginTestHost } from "@reelvault/sdk/testing";

import {
	CollectionGapsService,
	isFreshCachedCollection,
	resolvePartStatuses,
} from "../plugins/tmdb/src/collection-gaps/collection-gaps.service";
import type { TmdbCollectionPart } from "../plugins/tmdb/src/collection-gaps/collection-gaps.types";

type Config = ConstructorParameters<typeof CollectionGapsService>[1];

const CONFIG = { apiKey: "test-key", language: "en-US", cacheHours: 12 } satisfies Config;
const COLLECTION_ID = 12;

const COLLECTION_PAYLOAD = {
	id: COLLECTION_ID,
	name: "Test Collection",
	overview: "A test collection",
	poster_path: "/collection.jpg",
	backdrop_path: "/backdrop.jpg",
	parts: [
		{ id: 105, title: "Part One", original_title: "Part One Original", release_date: "2001-01-01", poster_path: "/105.jpg" },
		{ id: 165, title: "Part Two", original_title: null, release_date: null, poster_path: null },
		{ id: 196, title: "Part Three", original_title: null, release_date: "2010-05-05", poster_path: null },
	],
};

function tmdbResponse(input: string | URL, requested: string[]): Response {
	const url = new URL(String(input));
	requested.push(url.pathname);
	return new Response(JSON.stringify(COLLECTION_PAYLOAD), { headers: { "content-type": "application/json" } });
}

function createService(requested: string[] = []) {
	const host = createPluginTestHost({ config: CONFIG });
	// The SDK test host's default fetch is a stub; inject a local TMDB responder.
	Object.assign(host.http, { fetch: (input: string | URL) => tmdbResponse(input, requested) });

	host.setMetadataItem({
		id: "meta-105",
		title: "Owned local title",
		type: "movie",
		releaseDate: "2001-01-01",
		contentRating: null,
		externalIds: [{ providerId: "tmdb", entityType: "movie", externalId: "105" }],
	});
	host.setMediaFile({ id: "file-105", metadataId: "meta-105", fileName: "part-one.mkv", available: true });
	host.setMetadataItem({
		id: "meta-165",
		title: "No file local title",
		type: "movie",
		releaseDate: "2005-02-02",
		contentRating: null,
		externalIds: [{ providerId: "tmdb", entityType: "movie", externalId: "165" }],
	});

	return { service: new CollectionGapsService(host, CONFIG), requested, host };
}

const parts: TmdbCollectionPart[] = [
	{
		tmdbId: 11,
		title: "Part One",
		originalTitle: null,
		releaseDate: "2001-05-12",
		posterUrl: "https://image.tmdb.org/t/p/w500/one.jpg",
	},
	{
		tmdbId: 22,
		title: "Part Two",
		originalTitle: "Part Two Original",
		releaseDate: null,
		posterUrl: null,
	},
	{
		tmdbId: 33,
		title: "Part Three",
		originalTitle: null,
		releaseDate: "2010-01-01",
		posterUrl: null,
	},
];

const availability: MetadataAvailability[] = [
	{ externalId: "22", metadataId: "meta-22-first", title: "Część druga", type: "movie", hasFiles: false, fileCount: 0 },
	{ externalId: "11", metadataId: "meta-11-no-file", title: "Part One (no file)", type: "movie", hasFiles: false, fileCount: 0 },
	{ externalId: "22", metadataId: "meta-22-second", title: "Part Two again", type: "movie", hasFiles: false, fileCount: 0 },
	{ externalId: "11", metadataId: "meta-11-owned", title: "Part One (owned)", type: "movie", hasFiles: true, fileCount: 2 },
];

describe("resolvePartStatuses", () => {
	test("prefers the local row with files and otherwise the first row", () => {
		expect(resolvePartStatuses(parts, availability)).toEqual([
			{
				tmdbId: 11,
				title: "Part One",
				originalTitle: null,
				releaseDate: "2001-05-12",
				posterUrl: "https://image.tmdb.org/t/p/w500/one.jpg",
				status: "owned",
				metadataId: "meta-11-owned",
				localTitle: "Part One (owned)",
			},
			{
				tmdbId: 22,
				title: "Part Two",
				originalTitle: "Part Two Original",
				releaseDate: null,
				posterUrl: null,
				status: "no-file",
				metadataId: "meta-22-first",
				localTitle: "Część druga",
			},
			{
				tmdbId: 33,
				title: "Part Three",
				originalTitle: null,
				releaseDate: "2010-01-01",
				posterUrl: null,
				status: "missing",
				metadataId: null,
				localTitle: null,
			},
		]);
	});
});

describe("isFreshCachedCollection", () => {
	const entry = {
		fetchedAt: 1_000_000,
		collection: { tmdbId: 7, name: "Collection", overview: null, posterUrl: null, backdropUrl: null, parts: [] },
	};

	test("expires at the configured number of hours and treats zero as no cache", () => {
		expect(isFreshCachedCollection(entry, 12, 1_000_000 + 12 * 3_600_000 - 1)).toBe(true);
		expect(isFreshCachedCollection(entry, 12, 1_000_000 + 12 * 3_600_000)).toBe(false);
		expect(isFreshCachedCollection(entry, 0, 1_000_000)).toBe(false);
	});
});

describe("collection gaps service", () => {
	test("combines a TMDB collection with library availability", async () => {
		const { service, requested } = createService();

		const result = await service.getGaps(COLLECTION_ID, false);

		expect(requested).toEqual(["/3/collection/12"]);
		expect(result.collection.partCount).toBe(3);
		expect(result.collection.ownedCount).toBe(1);
		expect(result.collection.missingCount).toBe(2);
		expect(result.collection.incomplete).toBe(true);
		expect(result.parts.map((part) => part.status)).toEqual(["owned", "no-file", "missing"]);
		expect(result.parts.map((part) => [part.metadataId, part.localTitle])).toEqual([
			["meta-105", "Owned local title"],
			["meta-165", "No file local title"],
			[null, null],
		]);
	});

	test("a second lookup without refresh is served from a fresh cache", async () => {
		const { service, requested } = createService();

		const first = await service.getGaps(COLLECTION_ID, false);
		const second = await service.getGaps(COLLECTION_ID, false);

		expect(first.collection.cached).toBe(false);
		expect(second.collection.cached).toBe(true);
		expect(requested).toEqual(["/3/collection/12"]);
	});

	test("the persistent collection cache is bounded, evicting the oldest entries", async () => {
		const { service, host } = createService();
		// The bound mirrored here is MAX_CACHED_COLLECTIONS in the service.
		const bound = 100;
		for (let index = 0; index < bound; index += 1) {
			await host.storage.set(`collection-gaps.collection.en-US.${1000 + index}`, {
				fetchedAt: 1_000 + index * 1_000,
				collection: { tmdbId: 1000 + index, name: "Seeded", overview: null, posterUrl: null, backdropUrl: null, parts: [] },
			});
		}

		await service.getGaps(COLLECTION_ID, false);

		const keys = await host.storage.list("collection-gaps.collection");
		expect(keys).toHaveLength(bound);
		expect(keys).not.toContain("collection-gaps.collection.en-US.1000");
		expect(keys).toContain(`collection-gaps.collection.en-US.${COLLECTION_ID}`);
	});

	test("refresh=true fetches the collection from TMDB again", async () => {
		const { service, requested } = createService();

		const first = await service.getGaps(COLLECTION_ID, false);
		const refreshed = await service.getGaps(COLLECTION_ID, true);

		expect(first.collection.cached).toBe(false);
		expect(refreshed.collection.cached).toBe(false);
		expect(requested).toEqual(["/3/collection/12", "/3/collection/12"]);
	});
});
