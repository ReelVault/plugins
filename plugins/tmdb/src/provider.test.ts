import { afterEach, describe, expect, test } from "bun:test";

import { TMDBError } from "@lorenzopant/tmdb";
import type { MetadataProviderContext, PluginFetch } from "@reelvault/sdk/plugin";

import type { TmdbConfig } from "../config";
import { createTmdbProvider } from "./provider";

// Assembled at runtime so secret scanners do not flag this synthetic fixture.
const JWT_API_KEY = ["eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", "eyJleHAiOjk5OTk5OTk5OTl9", "signature"].join(".");
const originalFetch = globalThis.fetch;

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

afterEach(() => {
	globalThis.fetch = originalFetch;
});

function inputUrl(input: RequestInfo | URL): string {
	if (typeof input === "string") return input;
	if (input instanceof URL) return input.href;
	return input.url;
}

/** Makes any use of the global fetch fail loudly and records the attempt. */
function poisonGlobalFetch(): string[] {
	const calls: string[] = [];
	globalThis.fetch = ((input: RequestInfo | URL) => {
		calls.push(inputUrl(input));
		return Promise.reject(new Error("the TMDB provider must not use the global fetch"));
	}) as unknown as typeof fetch;
	return calls;
}

function jsonResponse(payload: unknown): Response {
	return new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } });
}

interface RecordedCall {
	url: string;
	init: RequestInit | undefined;
}

function movieDetails(overview: string) {
	return {
		id: 550,
		title: "Fight Club",
		original_title: "Fight Club",
		overview,
		tagline: "",
		release_date: "1999-10-15",
		status: "Released",
		budget: 63_000_000,
		revenue: 100_000_000,
		vote_average: 8.4,
		vote_count: 29_000,
		popularity: 61.4,
		poster_path: "/fight-club.jpg",
		backdrop_path: null,
		belongs_to_collection: null,
		production_companies: [],
		genres: [],
		credits: { cast: [], crew: [] },
		keywords: { keywords: [] },
	};
}

function stubHttp(calls: RecordedCall[]): PluginFetch {
	return (input, init) => {
		const url = inputUrl(input);
		calls.push({ url, init });
		if (url.includes("/search/movie")) {
			return Promise.resolve(
				jsonResponse({
					page: 1,
					total_pages: 1,
					total_results: 1,
					results: [
						{
							id: 550,
							title: "Fight Club",
							original_title: "Fight Club",
							original_language: "en",
							release_date: "1999-10-15",
							poster_path: "/fight-club.jpg",
							overview: "A ticking-time-bomb insomniac and a slippery soap salesman.",
							popularity: 61.4,
							vote_average: 8.4,
							vote_count: 29_000,
						},
					],
				}),
			);
		}
		if (url.includes("/movie/550")) {
			const language = new URL(url).searchParams.get("language");
			return Promise.resolve(jsonResponse(movieDetails(language === "fr-FR" ? "Résumé français." : "")));
		}
		return Promise.reject(new Error(`unexpected TMDB URL in test: ${url}`));
	};
}

async function createProvider(http: PluginFetch, apiKey = "test-api-key") {
	const config: TmdbConfig = {
		apiKey,
		language: "en-US",
		searchLanguage: "en-US",
		fallbackLanguage: "fr-FR",
		cacheHours: 12,
	};
	const provider = createTmdbProvider(config);
	await provider.initialize({ logger, http, config: {} });
	return provider;
}

describe("TMDB provider version", () => {
	test("reported version equals the packaged plugin.json version", async () => {
		const manifest: unknown = JSON.parse(await Bun.file(new URL("../plugin.json", import.meta.url)).text());
		const packagedVersion = typeof manifest === "object" && manifest !== null ? Reflect.get(manifest, "version") : undefined;
		expect(typeof packagedVersion).toBe("string");

		const provider = createTmdbProvider({
			apiKey: "test-api-key",
			language: "en-US",
			searchLanguage: "en-US",
			fallbackLanguage: "fr-FR",
			cacheHours: 12,
		});

		expect(provider.version).toBe(packagedVersion);
	});
});

describe("TMDB provider connection test", () => {
	test("makes a real guarded request and reports success", async () => {
		const globalCalls = poisonGlobalFetch();
		const calls: RecordedCall[] = [];
		const http: PluginFetch = (input, init) => {
			calls.push({ url: inputUrl(input), init });
			return Promise.resolve(jsonResponse({ images: {} }));
		};
		const provider = await createProvider(http);

		const ok = await provider.test?.();

		expect(ok).toBe(true);
		expect(calls.map((call) => new URL(call.url).pathname)).toEqual(["/3/configuration"]);
		expect(globalCalls).toEqual([]);
	});

	test("reports failure when no API key is configured", async () => {
		const globalCalls = poisonGlobalFetch();
		const provider = await createProvider(() => Promise.reject(new Error("unexpected request")), "");

		expect(await provider.test?.()).toBe(false);
		await expect(provider.search("movie", "Fight Club")).rejects.toThrow("TMDB API key is not configured");
		expect(globalCalls).toEqual([]);
	});

	test("reports failure when TMDB rejects the credentials", async () => {
		const globalCalls = poisonGlobalFetch();
		const http: PluginFetch = () => Promise.resolve(new Response(JSON.stringify({ status_message: "Invalid API key" }), { status: 401 }));
		const provider = await createProvider(http);

		const ok = await provider.test?.();

		expect(ok).toBe(false);
		expect(globalCalls).toEqual([]);
	});
});

describe("TMDB provider guarded fetch", () => {
	test("search goes through context.http, never the global fetch", async () => {
		const globalCalls = poisonGlobalFetch();
		const calls: RecordedCall[] = [];
		const provider = await createProvider(stubHttp(calls));

		const results = await provider.search("movie", "Fight Club");

		expect(results).toEqual([
			expect.objectContaining({
				externalId: "550",
				title: "Fight Club",
				posterPath: "https://image.tmdb.org/t/p/original/fight-club.jpg",
			}),
		]);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toStartWith("https://api.themoviedb.org/3/search/movie?");
		expect(calls[0]?.url).toContain("api_key=test-api-key");
		expect(calls[0]?.url).toContain("query=Fight+Club");
		expect(globalCalls).toEqual([]);
	});

	test("details and its fallback client both go through context.http", async () => {
		const globalCalls = poisonGlobalFetch();
		const calls: RecordedCall[] = [];
		const provider = await createProvider(stubHttp(calls));

		const details = await provider.getDetails("movie", "550");

		expect(details?.overview).toBe("Résumé français.");
		expect(details?.hasMissingTranslation).toBe(true);
		expect(calls).toHaveLength(2);
		expect(calls.every((call) => call.url.startsWith("https://api.themoviedb.org/3/movie/550?"))).toBe(true);
		expect(calls[0]?.url).toContain("language=en-US");
		expect(calls[1]?.url).toContain("language=fr-FR");
		expect(globalCalls).toEqual([]);
	});

	test("a JWT key is sent as a bearer token through context.http, not in the URL", async () => {
		const globalCalls = poisonGlobalFetch();
		const calls: RecordedCall[] = [];
		const provider = await createProvider(stubHttp(calls), JWT_API_KEY);

		await provider.search("movie", "Fight Club");

		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).not.toContain("api_key=");
		const headers = calls[0]?.init?.headers as Record<string, string>;
		expect(headers.Authorization).toBe(`Bearer ${JWT_API_KEY}`);
		expect(globalCalls).toEqual([]);
	});

	test("an upstream error propagates instead of turning into empty results", async () => {
		const globalCalls = poisonGlobalFetch();
		const http: PluginFetch = () =>
			Promise.resolve(
				new Response(JSON.stringify({ status_message: "Invalid API key", status_code: 7 }), {
					status: 401,
					statusText: "Unauthorized",
					headers: { "Content-Type": "application/json" },
				}),
			);
		const provider = await createProvider(http);

		await expect(provider.search("movie", "Fight Club")).rejects.toBeInstanceOf(TMDBError);
		expect(globalCalls).toEqual([]);
	});

	test("every provider lookup propagates non-404 upstream failures", async () => {
		const globalCalls = poisonGlobalFetch();
		const http: PluginFetch = () =>
			Promise.resolve(
				new Response(JSON.stringify({ status_message: "Invalid API key", status_code: 7 }), {
					status: 401,
					statusText: "Unauthorized",
					headers: { "Content-Type": "application/json" },
				}),
			);
		const provider = await createProvider(http);

		for (const lookup of [
			() => provider.getDetails("movie", "550"),
			() => provider.getImages?.("movie", "550"),
			() => provider.getSeasonDetails("550", 1),
			() => provider.getEpisodeDetails("550", 1, 1),
			() => provider.getPersonDetails?.("123"),
			() => provider.discover?.({ type: "movie", category: "popular" }),
			() => provider.getGenres?.("movie"),
		]) {
			await expect(lookup()).rejects.toBeInstanceOf(TMDBError);
		}
		expect(globalCalls).toEqual([]);
	});

	test("search and getGenres propagate 404 because a missing endpoint is not an empty result", async () => {
		const globalCalls = poisonGlobalFetch();
		const http: PluginFetch = () =>
			Promise.resolve(
				new Response(JSON.stringify({ status_message: "The resource you requested could not be found.", status_code: 34 }), {
					status: 404,
					statusText: "Not Found",
					headers: { "Content-Type": "application/json" },
				}),
			);
		const provider = await createProvider(http);

		await expect(provider.search("movie", "Fight Club")).rejects.toBeInstanceOf(TMDBError);
		await expect(provider.search("tv_show", "Fight Club")).rejects.toBeInstanceOf(TMDBError);
		await expect(provider.getGenres?.("movie")).rejects.toBeInstanceOf(TMDBError);
		await expect(provider.getGenres?.("tv_show")).rejects.toBeInstanceOf(TMDBError);
		expect(globalCalls).toEqual([]);
	});

	test("a missing entity (404) stays an empty result while other failures propagate", async () => {
		const globalCalls = poisonGlobalFetch();
		const http: PluginFetch = () =>
			Promise.resolve(
				new Response(JSON.stringify({ status_message: "The resource you requested could not be found.", status_code: 34 }), {
					status: 404,
					statusText: "Not Found",
					headers: { "Content-Type": "application/json" },
				}),
			);
		const provider = await createProvider(http);

		await expect(provider.getDetails("movie", "999")).resolves.toBeNull();
		await expect(provider.getImages?.("movie", "999")).resolves.toEqual([]);
		await expect(provider.getSeasonDetails("999", 1)).resolves.toBeNull();
		await expect(provider.getEpisodeDetails("999", 1, 1)).resolves.toBeNull();
		await expect(provider.getPersonDetails?.("999")).resolves.toBeNull();
		await expect(provider.discover?.({ type: "movie", category: "popular" })).resolves.toEqual({
			items: [],
			page: 1,
			totalPages: 0,
			totalResults: 0,
		});
		expect(globalCalls).toEqual([]);
	});
});
