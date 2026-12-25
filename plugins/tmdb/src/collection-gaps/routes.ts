import { ok, type PluginHost, type PluginHttpResponse, route, t } from "@reelvault/sdk/plugin";

import { type CollectionGapsConfig, CollectionGapsService } from "./collection-gaps.service";
import { TmdbCollectionsError } from "./tmdb-collections.client";

/** Custom plugin error codes are accepted on the wire but not in the SDK's catalogued ErrorCode union. */
function failWithCode(
	status: number,
	code: string,
	params?: Readonly<Record<string, string | number | boolean | null | undefined>>,
): PluginHttpResponse {
	const defined = params ? Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined)) : undefined;
	return {
		status,
		body: {
			type: "about:blank",
			status,
			statusCode: status,
			code,
			...(defined && Object.keys(defined).length > 0 ? { params: defined } : {}),
		},
	};
}

const GapParams = t.Object({ tmdbId: t.String() });
const GapQuery = t.Object({ refresh: t.Optional(t.String()) });
const TMDB_ID_PATTERN = /^\d+$/;

function tmdbFailure(error: TmdbCollectionsError) {
	if (error.code === "not_found") return failWithCode(404, "collection-gaps.tmdb_not_found");
	if (error.code === "auth_failed") return failWithCode(502, "collection-gaps.tmdb_auth_failed", { status: error.status });
	return failWithCode(502, "collection-gaps.tmdb_unavailable", error.status === undefined ? undefined : { status: error.status });
}

/**
 * Registers the collection-gaps routes and the admin page's backend on the TMDB
 * plugin. The key and language are the ones the metadata provider already uses.
 */
export async function registerCollectionGapsRoutes(host: PluginHost): Promise<void> {
	// The compatibility smoke test calls setup() without parsing config, so the
	// declared defaults cannot be assumed to exist on the test host.
	const apiKey = typeof host.config.apiKey === "string" ? host.config.apiKey.trim() : "";
	const language = typeof host.config.language === "string" && host.config.language !== "" ? host.config.language : "en-US";
	const cacheHours = typeof host.config.cacheHours === "number" && Number.isFinite(host.config.cacheHours) ? host.config.cacheHours : 12;
	const runtimeConfig: CollectionGapsConfig = { apiKey, language, cacheHours };
	const service = new CollectionGapsService(host, runtimeConfig);

	await host.routes.register(
		route({
			method: "GET",
			path: "/collection-gaps/status",
			access: "admin",
			handler: () => ok({ configured: apiKey !== "", language, cacheHours }),
		}),
	);

	await host.routes.register(
		route({
			method: "GET",
			path: "/collection-gaps/collections/:tmdbId/gaps",
			access: "admin",
			params: GapParams,
			query: GapQuery,
			handler: async ({ params, query }) => {
				const rawId = params.tmdbId.trim();
				if (!TMDB_ID_PATTERN.test(rawId)) return failWithCode(400, "collection-gaps.invalid_tmdb_id");
				const tmdbId = Number(rawId);
				if (!Number.isSafeInteger(tmdbId) || tmdbId <= 0) return failWithCode(400, "collection-gaps.invalid_tmdb_id");
				if (apiKey === "") return failWithCode(409, "collection-gaps.api_key_missing");

				try {
					return ok(await service.getGaps(tmdbId, query.refresh === "true"));
				} catch (error) {
					if (error instanceof TmdbCollectionsError) return tmdbFailure(error);

					host.logger.error("Collection Gaps: unexpected collection lookup failure", error);
					return failWithCode(500, "collection-gaps.lookup_failed");
				}
			},
		}),
	);
}
