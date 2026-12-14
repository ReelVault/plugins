import { definePlugin, ok, route, t } from "@reelvault/sdk/plugin";
import { config } from "./config";
import { TrailersManager } from "./src/trailers-manager";

const TrailerQuery = t.Object({
	metadataId: t.Optional(t.String()),
	title: t.Optional(t.String()),
	mediaType: t.Optional(t.Union([t.Literal("movie"), t.Literal("tv_show")])),
	tmdbId: t.Optional(t.String()),
	year: t.Optional(t.String()),
});

export default definePlugin(config, {
	async setup(host) {
		const manager = new TrailersManager(host, host.config);

		host.logger.info("Trailers plugin initialized", {
			preferredLanguage: host.config.preferredLanguage,
		});

		// 1. HTTP route: GET /trailer - fetch a trailer for a specific title
		await host.routes.register(
			route({
				method: "GET",
				path: "/trailer",
				access: "user",
				query: TrailerQuery,
				handler: async ({ query }) => {
					const metadataId = query.metadataId ?? "";
					const mediaType = query.mediaType ?? "movie";
					const tmdbId = query.tmdbId !== undefined ? Number(query.tmdbId) : undefined;
					const year = query.year !== undefined ? Number(query.year) : undefined;

					if (!(metadataId || query.title || tmdbId)) {
						return ok({ found: false, code: "trailer.params_required" });
					}

					const trailer = await manager.getTrailer(metadataId, {
						tmdbId,
						title: query.title,
						mediaType,
						year,
					});

					if (!trailer) {
						return ok({ found: false, message: "No trailer found for this title." });
					}

					// Flattened so the schema can read `data.trailer.trailerKey` (the
					// response is stored verbatim under the schema's `trailer` source).
					return ok({ found: true, ...trailer });
				},
			}),
		);

		// 2. HTTP route: GET /stats - trailer statistics
		await host.routes.register({
			method: "GET",
			path: "/stats",
			access: "admin",
			handler: async () => {
				const stats = await manager.getStats();
				return ok({
					...stats,
					config: { preferredLanguage: host.config.preferredLanguage },
				});
			},
		});
	},
});
