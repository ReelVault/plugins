import { describe, expect, test } from "bun:test";

import type { MetadataItem } from "@reelvault/sdk/common";
import type { PluginFetch, ProviderDiscoveryResult, ProviderSearchResult } from "@reelvault/sdk/plugin";
import { createPluginTestHost } from "@reelvault/sdk/testing";

import type { CinemamodeConfig } from "../config";
import plugin from "../index";
import { PreRollManager } from "./pre-roll.manager";

const MOVIE_VIDEOS_PATH = /\/movie\/(\d+)\/videos/;

const CONFIG: CinemamodeConfig = {
	enabled: true,
	tmdbApiKey: "test-key",
	language: "en-US",
	trailerCount: 3,
	libraryOnly: false,
};

function metadataItem(id: string, title: string, tmdbId: string): MetadataItem {
	return {
		id,
		type: "movie",
		title,
		releaseDate: "2000-01-01",
		contentRating: null,
		externalIds: [{ providerId: "tmdb", entityType: "movie", externalId: tmdbId }],
	};
}

function inputUrl(input: RequestInfo | URL): string {
	if (typeof input === "string") return input;
	if (input instanceof URL) return input.href;
	return input.url;
}

function tmdbFetch(requests: string[]): PluginFetch {
	return (input) => {
		const url = inputUrl(input);
		requests.push(url);
		const match = MOVIE_VIDEOS_PATH.exec(url);
		if (!match) return Promise.reject(new Error(`unexpected TMDB URL: ${url}`));
		const key = `trailer-${match[1]}`;
		return Promise.resolve(
			new Response(
				JSON.stringify({
					results: [
						{
							id: key,
							iso_639_1: "en",
							iso_3166_1: "US",
							key,
							name: "Official Trailer",
							site: "YouTube",
							size: 1080,
							type: "Trailer",
							official: true,
							published_at: "2020-01-01T00:00:00.000Z",
						},
					],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			),
		);
	};
}

describe("cinemamode route schemas", () => {
	test("both routes require a mediaFileId within the pre-roll cache key limit", async () => {
		const host = createPluginTestHost({ config: CONFIG });
		type Host = Parameters<NonNullable<typeof plugin.setup>>[0];
		await plugin.setup(host as unknown as Host);
		const user = { id: "alice", role: "user" };
		const admin = { id: "admin", role: "admin" };

		const invalidQueries: Array<Record<string, string>> = [{}, { mediaFileId: "x".repeat(120) }];
		for (const [path, caller] of [
			["/pre-roll", user],
			["/preview", admin],
		] as const) {
			for (const query of invalidQueries) {
				await expect(host.callRoute("GET", path, { user: caller, query })).rejects.toMatchObject({
					code: "plugin.route_request_invalid",
				});
			}
		}

		const accepted = await host.callRoute("GET", "/pre-roll", { user, query: { mediaFileId: "x".repeat(119) } });
		expect(accepted.status).toBe(200);
	});
});

describe("cinemamode pre-roll candidate selection", () => {
	test("keeps each owned candidate once with its library metadata link when provider-only titles are allowed", async () => {
		const host = createPluginTestHost({ config: CONFIG });
		host.setMediaFile({ id: "file-1", metadataId: "meta-source", fileName: "source.mkv", available: true });
		host.setMetadataItem(metadataItem("meta-source", "Source Film", "100"));
		host.setMediaFile({ id: "owned-file", metadataId: "meta-owned", fileName: "owned.mkv", available: true });
		host.setMetadataItem(metadataItem("meta-owned", "Owned Film", "200"));

		const discovered: ProviderSearchResult[] = [
			{ externalId: "200", title: "Owned Film", releaseDate: "2001-01-01" },
			{ externalId: "300", title: "Provider Film", releaseDate: "2002-01-01" },
		];
		Object.assign(host.providers, {
			discover: (): Promise<ProviderDiscoveryResult> =>
				Promise.resolve({
					providerId: "tmdb",
					items: discovered,
					page: 1,
					totalPages: 1,
					totalResults: discovered.length,
				}),
		});
		const requests: string[] = [];
		Object.assign(host.http, { fetch: tmdbFetch(requests) });

		const manager = new PreRollManager(host, CONFIG);
		const response = await manager.getPreRoll("file-1");

		expect(response.entries).toHaveLength(2);
		expect(response.entries.map((entry) => entry.key).toSorted()).toEqual(["trailer-200", "trailer-300"]);
		const owned = response.entries.find((entry) => entry.key === "trailer-200");
		const providerOnly = response.entries.find((entry) => entry.key === "trailer-300");
		expect(owned?.metadataId).toBe("meta-owned");
		expect(providerOnly?.metadataId).toBeUndefined();
		expect(requests.map((url) => new URL(url).pathname).toSorted()).toEqual(["/3/movie/200/videos", "/3/movie/300/videos"]);
	});

	test("an expired pre-roll cache entry is deleted on read", async () => {
		const host = createPluginTestHost({ config: CONFIG });
		await host.storage.set("pre_roll_file-1", {
			cachedAt: new Date(Date.now() - 13 * 3600_000).toISOString(),
			entries: [{ kind: "youtube", key: "old", title: "Old", trailerName: "Old trailer" }],
		});
		const manager = new PreRollManager(host, CONFIG);

		expect(await manager.getPreRoll("file-1")).toEqual({ entries: [] });
		expect(await host.storage.get("pre_roll_file-1")).toBeUndefined();
	});

	test("a failing pre-roll cache write does not fail playback", async () => {
		const host = createPluginTestHost({ config: CONFIG });
		host.setMediaFile({ id: "file-1", metadataId: "meta-source", fileName: "source.mkv", available: true });
		host.setMetadataItem(metadataItem("meta-source", "Source Film", "100"));
		host.setMediaFile({ id: "owned-file", metadataId: "meta-owned", fileName: "owned.mkv", available: true });
		host.setMetadataItem(metadataItem("meta-owned", "Owned Film", "200"));

		const discovered: ProviderSearchResult[] = [{ externalId: "200", title: "Owned Film", releaseDate: "2002-01-01" }];
		Object.assign(host.providers, {
			discover: (): Promise<ProviderDiscoveryResult> =>
				Promise.resolve({ providerId: "tmdb", items: discovered, page: 1, totalPages: 1, totalResults: discovered.length }),
		});
		const requests: string[] = [];
		Object.assign(host.http, { fetch: tmdbFetch(requests) });

		// Every pre-roll cache write fails, as when the store is full.
		const originalSet = host.storage.set.bind(host.storage);
		host.storage.set = (key: string, value: unknown): Promise<void> =>
			key.startsWith("pre_roll_") ? Promise.reject(new Error("storage full")) : originalSet(key, value);

		const manager = new PreRollManager(host, CONFIG);
		const response = await manager.getPreRoll("file-1");

		expect(response.entries).toHaveLength(1);
		expect(response.entries[0]?.key).toBe("trailer-200");
	});
});
