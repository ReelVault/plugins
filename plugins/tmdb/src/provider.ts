import type {
	MetadataProvider,
	MetadataProviderContext,
	ProviderEpisodeResult,
	ProviderImageResult,
	ProviderMediaType,
	ProviderMetadataResult,
	ProviderPersonResult,
	ProviderRequestHints,
	ProviderSearchResult,
	ProviderSeasonResult,
} from "@reelvault/sdk/plugin";
import type { TmdbConfig } from "../config";
import manifest from "../plugin.json" with { type: "json" };
import { discoverTmdb, getTmdbGenres } from "./discovery";
import { getDetailsEpisode } from "./routes/details-episode";
import { getDetailsMovie } from "./routes/details-movie";
import { getDetailsPerson } from "./routes/details-person";
import { getDetailsSeason } from "./routes/details-season";
import { getDetailsSeries } from "./routes/details-series";
import { searchMovie } from "./routes/search-movie";
import { searchSeries } from "./routes/search-series";
import { TMDBApi } from "./tmdb";

export function createTmdbProvider(config: TmdbConfig): MetadataProvider {
	let api: TMDBApi | undefined;
	let logger: MetadataProviderContext["logger"] | undefined;

	const getApi = (): TMDBApi => {
		if (!api) throw new Error("TMDB provider has not been initialized");
		return api;
	};

	const provider: MetadataProvider = {
		id: "tmdb",
		name: "TMDB",
		version: manifest.version,
		supportedTypes: ["movie", "tv_show"],

		initialize(context) {
			logger = context.logger;
			api = new TMDBApi(config.apiKey, context.http, config.language, config.searchLanguage, config.fallbackLanguage);
		},

		async search(type: ProviderMediaType, query: string, year?: number, hints?: ProviderRequestHints): Promise<ProviderSearchResult[]> {
			if (!query.trim()) return [];
			try {
				if (type === "tv_show") {
					return await searchSeries(getApi(), query, year, hints?.language);
				}

				return await searchMovie(getApi(), query, year, hints?.language);
			} catch (error) {
				logger?.error("TMDB search failed", error, { type, query, year });
				return [];
			}
		},

		async getDetails(type: ProviderMediaType, externalId: string, hints?: ProviderRequestHints): Promise<ProviderMetadataResult | null> {
			try {
				if (type === "tv_show") {
					return await getDetailsSeries(getApi(), externalId, hints?.language);
				}

				return await getDetailsMovie(getApi(), externalId, hints?.language);
			} catch (error) {
				logger?.error("TMDB metadata details failed", error, { type, externalId });
				return null;
			}
		},

		async getImages(type: ProviderMediaType, externalId: string): Promise<ProviderImageResult[]> {
			try {
				const id = Number(externalId);
				const imageLanguages: Array<"pl" | "en" | "null"> = ["pl", "en", "null"];
				const data =
					type === "movie"
						? await getApi().client.movies.images({ movie_id: id, include_image_language: imageLanguages })
						: await getApi().client.tv_series.images({ series_id: id, include_image_language: imageLanguages });
				return [
					...data.posters.flatMap((image) => {
						const url = getApi().getImagePath(image.file_path);
						return url
							? [
									{
										type: "poster" as const,
										url,
										width: image.width,
										height: image.height,
										language: image.iso_639_1,
										score: image.vote_average,
									},
								]
							: [];
					}),
					...data.backdrops.flatMap((image) => {
						const url = getApi().getImagePath(image.file_path);
						return url
							? [
									{
										type: "backdrop" as const,
										url,
										width: image.width,
										height: image.height,
										language: image.iso_639_1,
										score: image.vote_average,
									},
								]
							: [];
					}),
				];
			} catch (error) {
				logger?.error("TMDB artwork lookup failed", error, { type, externalId });
				return [];
			}
		},

		async getSeasonDetails(externalId: string, seasonNumber: number, hints?: ProviderRequestHints): Promise<ProviderSeasonResult | null> {
			try {
				return await getDetailsSeason(getApi(), externalId, seasonNumber, hints?.language);
			} catch (error) {
				logger?.warn("TMDB season details failed", { externalId, seasonNumber, error: String(error) });
				return null;
			}
		},

		async getEpisodeDetails(
			externalId: string,
			seasonNumber: number,
			episodeNumber: number,
			hints?: ProviderRequestHints,
		): Promise<ProviderEpisodeResult | null> {
			try {
				return await getDetailsEpisode(getApi(), externalId, seasonNumber, episodeNumber, hints?.language);
			} catch (error) {
				// A missing episode is an upstream data gap (404), not a server
				// failure — the caller falls back to a placeholder episode.
				logger?.warn("TMDB episode details failed", { externalId, seasonNumber, episodeNumber, error: String(error) });
				return null;
			}
		},

		async getPersonDetails(externalId: string, hints?: ProviderRequestHints): Promise<ProviderPersonResult | null> {
			try {
				return await getDetailsPerson(getApi(), externalId, hints?.language);
			} catch (error) {
				logger?.error("TMDB person details failed", error, { externalId });
				return null;
			}
		},

		async discover(request) {
			try {
				return await discoverTmdb(getApi(), request);
			} catch (error) {
				logger?.error("TMDB discovery failed", error, { type: request.type, category: request.category });
				return { items: [], page: request.page ?? 1, totalPages: 0, totalResults: 0 };
			}
		},

		async getGenres(type) {
			try {
				return await getTmdbGenres(getApi(), type);
			} catch (error) {
				logger?.error("TMDB genres lookup failed", error, { type });
				return [];
			}
		},

		async test(): Promise<boolean> {
			if (!config.apiKey) {
				logger?.warn("TMDB API key is not configured");
				return false;
			}
			try {
				await getApi().client.configuration.details();
				return true;
			} catch (error) {
				logger?.error("TMDB test failed", error);
				return false;
			}
		},

		dispose() {
			api = undefined;
			logger = undefined;
		},
	};
	return provider;
}
