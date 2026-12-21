import { describe, expect, test } from "bun:test";

import type { MetadataProviderContext, PluginFetch } from "@reelvault/sdk/plugin";

import type { OmdbConfig } from "../config";
import { OmdbApiError } from "./omdb";
import { createOmdbProvider } from "./provider";

const CONFIG: OmdbConfig = { apiKey: "test-key", plot: "full" };
const logger = {
	trace: () => undefined,
	debug: () => undefined,
	info: () => undefined,
	warn: () => undefined,
	error: () => undefined,
	fatal: () => undefined,
	child: () => logger,
	time: () => () => undefined,
} as unknown as MetadataProviderContext["logger"];

async function createProvider(http: PluginFetch) {
	const provider = createOmdbProvider(CONFIG);
	await provider.initialize({ logger, http, config: {} });
	return provider;
}

describe("OMDb provider version", () => {
	test("reported version equals the packaged plugin.json version", async () => {
		const manifest: unknown = JSON.parse(await Bun.file(new URL("../plugin.json", import.meta.url)).text());
		const packagedVersion = typeof manifest === "object" && manifest !== null ? Reflect.get(manifest, "version") : undefined;
		expect(typeof packagedVersion).toBe("string");

		const provider = createOmdbProvider({ apiKey: "", plot: "full" });

		expect(provider.version).toBe(packagedVersion);
	});
});

describe("OMDb provider errors", () => {
	test("every provider lookup propagates upstream failures", async () => {
		const http: PluginFetch = () => Promise.resolve(new Response("upstream down", { status: 503, statusText: "Unavailable" }));
		const provider = await createProvider(http);

		for (const lookup of [
			() => provider.search("movie", "Fight Club"),
			() => provider.getDetails("movie", "tt0137523"),
			() => provider.getDetailsByExternalIds?.("movie", { imdb: "tt0137523" }),
			() => provider.getImages?.("movie", "tt0137523"),
			() => provider.getSeasonDetails("tt0903747", 1),
			() => provider.getEpisodeDetails("tt0903747", 1, 1),
		]) {
			await expect(lookup()).rejects.toBeInstanceOf(OmdbApiError);
		}
	});

	test("a rate-limit answer propagates instead of looking like no results", async () => {
		const http: PluginFetch = () =>
			Promise.resolve(
				new Response(JSON.stringify({ Response: "False", Error: "Request limit reached!" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			);
		const provider = await createProvider(http);

		await expect(provider.search("movie", "Fight Club")).rejects.toBeInstanceOf(OmdbApiError);
	});

	test("an invalid API key answer propagates instead of looking like no results", async () => {
		const http: PluginFetch = () =>
			Promise.resolve(
				new Response(JSON.stringify({ Response: "False", Error: "Invalid API key!" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			);
		const provider = await createProvider(http);

		await expect(provider.search("movie", "Fight Club")).rejects.toBeInstanceOf(OmdbApiError);
		await expect(provider.getDetails("movie", "tt0137523")).rejects.toBeInstanceOf(OmdbApiError);
	});

	test("a missing title stays an empty result", async () => {
		const http: PluginFetch = () =>
			Promise.resolve(
				new Response(JSON.stringify({ Response: "False", Error: "Movie not found!" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			);
		const provider = await createProvider(http);

		await expect(provider.search("movie", "Missing")).resolves.toEqual([]);
		await expect(provider.getDetails("movie", "tt0000000")).resolves.toBeNull();
	});

	test("the connection test still reports failure instead of throwing", async () => {
		const http: PluginFetch = () => Promise.resolve(new Response("upstream down", { status: 503 }));
		const provider = await createProvider(http);

		await expect(provider.test?.()).resolves.toBe(false);
	});
});
