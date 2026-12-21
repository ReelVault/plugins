import { definePlugin, type ProviderDiscoveryCategory, type ProviderMediaType, t } from "@reelvault/sdk/plugin";

import { config } from "./config";
import { AvailabilityService } from "./src/availability";
import { AvailabilityChecker } from "./src/availability-checker";
import { DiscoverService } from "./src/discover-service";
import { GenreTilesService } from "./src/genre-tiles";
import { ProviderAccess } from "./src/provider-access";
import { RequestConflictError, RequestNotFoundError, RequestPermissionError, RequestsManager } from "./src/requests-manager";
import type { ComingSoonItem, CreateMediaRequestInput, MediaRequestStatus } from "./types";

const DISCOVERY_CATEGORIES: ReadonlySet<string> = new Set([
	"trending",
	"popular",
	"upcoming",
	"top_rated",
	"now_playing",
	"recommendations",
	"similar",
]);

/** Free-text caps at parse time: past these the stored value would breach the host's 64 KiB limit (HTTP 500) instead of a clean 400. */
const MAX_TITLE_CHARS = 500;
const MAX_SEARCH_CHARS = 500;
const MAX_TEXT_CHARS = 5_000;
const MAX_ID_CHARS = 256;
const MAX_POSTER_PATH_CHARS = 2_048;
const MAX_REQUESTER_NAME_CHARS = 500;
/** Route ids become storage keys (`media_request_<id>`): the host caps keys at 128 chars with a restricted charset, so an id outside this shape is a client error (400), not a storage failure (500). Generated ids are UUIDs; the shape also admits the shorter ids earlier versions stored. */
const MAX_ROUTE_ID_CHARS = 100;
const ROUTE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function isValidRouteId(id: string | undefined): id is string {
	return id !== undefined && id.length <= MAX_ROUTE_ID_CHARS && ROUTE_ID_PATTERN.test(id);
}

function parseMediaType(value: string | undefined): ProviderMediaType {
	return value === "tv_show" ? "tv_show" : "movie";
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function parseOptionalPositiveInt(value: string | undefined): number | undefined {
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined;
}

function isDiscoveryCategory(value: string | undefined): value is ProviderDiscoveryCategory {
	return value !== undefined && DISCOVERY_CATEGORIES.has(value);
}

function isRequestStatus(value: unknown): value is MediaRequestStatus {
	return value === "pending" || value === "approved" || value === "in_progress" || value === "available" || value === "rejected";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmpty(value: string | undefined): string | undefined {
	return value === undefined || value === "" ? undefined : value;
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
	const value = record[key];
	return typeof value === "string" && value !== "" ? value : undefined;
}

/** Validates an untyped HTTP body into a create-request payload. */
function parseCreateRequestInput(body: unknown): CreateMediaRequestInput | null {
	if (!isRecord(body)) return null;
	const title = typeof body.title === "string" ? body.title : "";
	const mediaType = body.mediaType === "movie" || body.mediaType === "tv_show" ? body.mediaType : undefined;
	if (!(title && mediaType) || title.length > MAX_TITLE_CHARS) return null;
	if (typeof body.overview === "string" && body.overview.length > MAX_TEXT_CHARS) return null;
	if (typeof body.notes === "string" && body.notes.length > MAX_TEXT_CHARS) return null;
	if (typeof body.providerId === "string" && body.providerId.length > MAX_ID_CHARS) return null;
	if (typeof body.externalId === "string" && body.externalId.length > MAX_ID_CHARS) return null;
	if (typeof body.tmdbId === "string" && body.tmdbId.length > MAX_ID_CHARS) return null;
	if (typeof body.imdbId === "string" && body.imdbId.length > MAX_ID_CHARS) return null;
	if (typeof body.posterPath === "string" && body.posterPath.length > MAX_POSTER_PATH_CHARS) return null;
	if (typeof body.requestedByName === "string" && body.requestedByName.length > MAX_REQUESTER_NAME_CHARS) return null;

	const year = typeof body.year === "number" && Number.isFinite(body.year) ? Math.floor(body.year) : undefined;
	const providerId = optionalString(body, "providerId");
	const externalId = optionalString(body, "externalId");
	const tmdbId = optionalString(body, "tmdbId");
	const imdbId = optionalString(body, "imdbId");
	const posterPath = optionalString(body, "posterPath");
	const overview = optionalString(body, "overview");
	const notes = optionalString(body, "notes");
	const requestedByName = optionalString(body, "requestedByName");

	return {
		title,
		mediaType,
		...(year !== undefined ? { year } : {}),
		...(providerId ? { providerId } : {}),
		...(externalId ? { externalId } : {}),
		...(tmdbId ? { tmdbId } : {}),
		...(imdbId ? { imdbId } : {}),
		...(posterPath ? { posterPath } : {}),
		...(overview ? { overview } : {}),
		...(notes ? { notes } : {}),
		...(requestedByName ? { requestedByName } : {}),
	};
}

const MEDIA_TYPE_SCHEMA = t.Union([t.Literal("movie"), t.Literal("tv_show")]);
const REQUEST_STATUS_SCHEMA = t.Union([
	t.Literal("pending"),
	t.Literal("approved"),
	t.Literal("in_progress"),
	t.Literal("available"),
	t.Literal("rejected"),
]);
const REQUEST_SCOPE_SCHEMA = t.Optional(t.Union([t.Literal("me"), t.Literal("all")]));
const MEDIA_TYPE_QUERY_SCHEMA = t.Optional(MEDIA_TYPE_SCHEMA);
const ID_FIELD_SCHEMA = t.Optional(t.String({ maxLength: MAX_ID_CHARS }));
const NUMERIC_QUERY_SCHEMA = (maxLength: number) => t.Optional(t.String({ maxLength, pattern: "^[0-9]+$" }));

const DiscoverQuerySchema = t.Object({
	category: t.Union([
		t.Literal("trending"),
		t.Literal("popular"),
		t.Literal("upcoming"),
		t.Literal("top_rated"),
		t.Literal("now_playing"),
		t.Literal("recommendations"),
		t.Literal("similar"),
	]),
	mediaType: MEDIA_TYPE_QUERY_SCHEMA,
	page: NUMERIC_QUERY_SCHEMA(8),
	window: t.Optional(t.Union([t.Literal("day"), t.Literal("week")])),
	genreId: ID_FIELD_SCHEMA,
	year: NUMERIC_QUERY_SCHEMA(8),
	providerId: ID_FIELD_SCHEMA,
	externalId: ID_FIELD_SCHEMA,
});
const SearchQuerySchema = t.Object({
	query: t.Optional(t.String({ maxLength: MAX_SEARCH_CHARS })),
	q: t.Optional(t.String({ maxLength: MAX_SEARCH_CHARS })),
	mediaType: MEDIA_TYPE_QUERY_SCHEMA,
});
const ProviderMediaQuerySchema = t.Object({
	mediaType: MEDIA_TYPE_QUERY_SCHEMA,
	providerId: ID_FIELD_SCHEMA,
});
const DetailsQuerySchema = t.Object({
	providerId: ID_FIELD_SCHEMA,
	externalId: ID_FIELD_SCHEMA,
	mediaType: MEDIA_TYPE_QUERY_SCHEMA,
});
const SeasonsQuerySchema = t.Object({
	providerId: ID_FIELD_SCHEMA,
	externalId: ID_FIELD_SCHEMA,
	mediaType: MEDIA_TYPE_QUERY_SCHEMA,
	seasonNumber: NUMERIC_QUERY_SCHEMA(8),
});
const RequestsListQuerySchema = t.Object({
	scope: REQUEST_SCOPE_SCHEMA,
	status: t.Optional(
		t.Union([
			t.Literal("pending"),
			t.Literal("approved"),
			t.Literal("in_progress"),
			t.Literal("available"),
			t.Literal("rejected"),
			t.Literal("all"),
		]),
	),
	mediaType: MEDIA_TYPE_QUERY_SCHEMA,
});
const SummaryQuerySchema = t.Object({ scope: REQUEST_SCOPE_SCHEMA });
const CreateRequestBodySchema = t.Object({
	title: t.String({ minLength: 1, maxLength: MAX_TITLE_CHARS }),
	mediaType: MEDIA_TYPE_SCHEMA,
	year: t.Optional(t.Number()),
	overview: t.Optional(t.String({ maxLength: MAX_TEXT_CHARS })),
	notes: t.Optional(t.String({ maxLength: MAX_TEXT_CHARS })),
	providerId: ID_FIELD_SCHEMA,
	externalId: ID_FIELD_SCHEMA,
	tmdbId: ID_FIELD_SCHEMA,
	imdbId: ID_FIELD_SCHEMA,
	posterPath: t.Optional(t.String({ maxLength: MAX_POSTER_PATH_CHARS })),
	requestedByName: t.Optional(t.String({ maxLength: MAX_REQUESTER_NAME_CHARS })),
});
const UpdateRequestBodySchema = t.Object({
	status: REQUEST_STATUS_SCHEMA,
	notes: t.Optional(t.String({ maxLength: MAX_TEXT_CHARS })),
});
const RouteIdParamsSchema = t.Object({
	id: t.String({ maxLength: MAX_ROUTE_ID_CHARS, pattern: ROUTE_ID_PATTERN.source }),
});

export default definePlugin(config, {
	async setup(host) {
		const manager = new RequestsManager(host, host.config);
		const checker = new AvailabilityChecker(host, manager);
		const providerAccess = new ProviderAccess(host);
		const availability = new AvailabilityService(host, manager);
		const discoverService = new DiscoverService(providerAccess, availability);
		const genreTiles = new GenreTilesService(discoverService);

		const notifyChange = (payload: Record<string, unknown>): void => {
			try {
				host.realtime.broadcast("requests.changed", payload);
			} catch (error) {
				host.logger.warn("Failed to broadcast requests change", { error });
			}
		};

		host.logger.info("Media Requests plugin initialized", {
			autoApprove: host.config.autoApprove,
			notifyOnAvailable: host.config.notifyOnAvailable,
			maxActiveRequestsPerUser: host.config.maxActiveRequestsPerUser,
		});

		// 1. Scheduled job (Scheduled tasks)
		await host.jobs.register({
			title: "Media requests sync",
			description: "Checks media requests against the library and marks fulfilled requests as available.",
			triggers: [{ type: "interval", intervalMinutes: 60 }],
			handler: async () => {
				const result = await checker.syncAllRequests();
				host.logger.info("Media requests sync completed", result);
				return;
			},
		});

		// 2. HTTP route: GET /providers - available metadata providers
		await host.routes.register({
			method: "GET",
			path: "/providers",
			access: "user",
			handler: async () => ({
				body: { providers: await providerAccess.list() },
			}),
		});

		// 3. HTTP route: GET /discover - trending / popular / upcoming, etc.
		await host.routes.register({
			method: "GET",
			path: "/discover",
			access: "user",
			query: DiscoverQuerySchema,
			handler: async ({ query }) => {
				if (!isDiscoveryCategory(query.category)) {
					return { status: 400, body: { code: "requests.invalid_category", error: "Invalid discovery category." } };
				}

				const result = await discoverService.discover({
					type: parseMediaType(query.mediaType),
					category: query.category,
					page: parsePositiveInt(query.page, 1),
					window: query.window === "day" ? "day" : "week",
					genreId: nonEmpty(query.genreId),
					year: parseOptionalPositiveInt(query.year),
					providerId: nonEmpty(query.providerId),
					externalId: nonEmpty(query.externalId),
				});

				return { body: result };
			},
		});

		// 4. HTTP route: GET /search - search movies and series
		await host.routes.register({
			method: "GET",
			path: "/search",
			access: "user",
			query: SearchQuerySchema,
			handler: async ({ query }) => {
				const text = (query.query ?? query.q ?? "").trim();
				if (!text) return { body: { items: [] } };

				const result = await discoverService.search(parseMediaType(query.mediaType), text);
				return { body: result };
			},
		});

		// 5. HTTP route: GET /genres - genres available from the provider
		await host.routes.register({
			method: "GET",
			path: "/genres",
			access: "user",
			query: ProviderMediaQuerySchema,
			handler: async ({ query }) => ({
				body: { genres: await discoverService.genres(parseMediaType(query.mediaType), nonEmpty(query.providerId)) },
			}),
		});

		// 6. HTTP route: GET /details - title details with availability
		await host.routes.register({
			method: "GET",
			path: "/details",
			access: "user",
			query: DetailsQuerySchema,
			handler: async ({ query }) => {
				const providerId = query.providerId;
				const externalId = query.externalId;
				if (!(providerId && externalId)) {
					return {
						status: 400,
						body: { code: "requests.params_required", error: "The 'providerId' and 'externalId' fields are required." },
					};
				}

				const details = await discoverService.details(providerId, parseMediaType(query.mediaType), externalId);
				if (!details) return { status: 404, body: { code: "requests.details_not_found", error: "Title details not found." } };
				return { body: details };
			},
		});

		// 6a. HTTP route: GET /seasons - a single season with its episodes
		await host.routes.register({
			method: "GET",
			path: "/seasons",
			access: "user",
			query: SeasonsQuerySchema,
			handler: async ({ query }) => {
				const providerId = query.providerId;
				const externalId = query.externalId;
				if (!(providerId && externalId)) {
					return {
						status: 400,
						body: { code: "requests.params_required", error: "The 'providerId' and 'externalId' fields are required." },
					};
				}

				const season = await discoverService.seasonDetails(providerId, externalId, parsePositiveInt(query.seasonNumber, 1));
				if (!season) return { status: 404, body: { code: "requests.season_not_found", error: "Season not found." } };
				return { body: season };
			},
		});

		// 6b. HTTP route: GET /genre-tiles - genres with a sample backdrop (tiles)
		await host.routes.register({
			method: "GET",
			path: "/genre-tiles",
			access: "user",
			query: ProviderMediaQuerySchema,
			handler: async ({ query }) => ({
				body: { tiles: await genreTiles.list(parseMediaType(query.mediaType), nonEmpty(query.providerId)) },
			}),
		});

		// 7. HTTP route: GET /requests - list requests
		await host.routes.register({
			method: "GET",
			path: "/requests",
			access: "user",
			query: RequestsListQuerySchema,
			handler: async ({ query, user }) => {
				const status = isRequestStatus(query.status) ? query.status : undefined;
				const mediaType = query.mediaType === "movie" || query.mediaType === "tv_show" ? query.mediaType : undefined;
				const scope = query.scope === "all" ? "all" : "me";

				// If the user asked for their own only, or is not an admin
				const isUserScope = scope === "me" || user.role !== "admin";
				const userId = isUserScope ? user.id : undefined;

				const requests = await manager.listRequests({
					userId,
					status,
					mediaType,
				});

				return {
					body: {
						requests,
						total: requests.length,
					},
				};
			},
		});

		// 8. HTTP route: GET /requests/summary - summary statistics
		await host.routes.register({
			method: "GET",
			path: "/requests/summary",
			access: "user",
			query: SummaryQuerySchema,
			handler: async ({ query, user }) => {
				const scope = query.scope === "all" && user.role === "admin" ? "all" : "me";
				const summary = await manager.getSummary(scope === "me" ? user.id : undefined);
				return {
					body: summary,
				};
			},
		});

		// 8a. HTTP route: GET /coming-soon - approved / in-progress requests for the dashboard section
		await host.routes.register({
			method: "GET",
			path: "/coming-soon",
			access: "user",
			handler: async () => {
				if (!host.config.showDashboardSection) {
					return { body: { enabled: false, items: [] } };
				}
				const requests = (await manager.listRequests({ statuses: ["approved", "in_progress"] }))
					.toSorted((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
					.slice(0, 20);
				// The shelf shows every user's requests to any signed-in caller, so it
				// receives only the fields it renders and links with — never who asked.
				const items: ComingSoonItem[] = requests.map((request) => ({
					id: request.id,
					title: request.title,
					mediaType: request.mediaType,
					...(request.year !== undefined ? { year: request.year } : {}),
					...(request.providerId !== undefined ? { providerId: request.providerId } : {}),
					...(request.externalId !== undefined ? { externalId: request.externalId } : {}),
					...(request.posterPath !== undefined ? { posterPath: request.posterPath } : {}),
					status: request.status,
				}));
				return { body: { enabled: true, items } };
			},
		});

		// 9. HTTP route: POST /requests - submit a new request
		await host.routes.register({
			method: "POST",
			path: "/requests",
			access: "user",
			body: CreateRequestBodySchema,
			handler: async ({ body, user }) => {
				const input = parseCreateRequestInput(body);
				if (!input) {
					return {
						status: 400,
						body: { code: "requests.invalid_request", error: "The 'title' and 'mediaType' ('movie' | 'tv_show') fields are required." },
					};
				}

				try {
					const request = await manager.createRequest(input, {
						userId: user.id,
						profileId: user.profileId,
					});

					notifyChange({ action: "created", requestId: request.id });

					return {
						status: 201,
						body: {
							success: true,
							request,
						},
					};
				} catch (err: unknown) {
					const message = err instanceof Error ? err.message : "Failed to create the request.";
					if (err instanceof RequestConflictError) {
						return { status: 409, body: { code: "requests.conflict", error: message } };
					}

					host.logger.error("Failed to create the request", err, { userId: user.id });
					return { status: 500, body: { code: "requests.create_failed", error: "Failed to create the request." } };
				}
			},
		});

		// 10. HTTP Route: PATCH /requests/:id - Zmiana statusu (akceptacja / odrzucenie)
		await host.routes.register({
			method: "PATCH",
			path: "/requests/:id",
			access: "admin",
			params: RouteIdParamsSchema,
			body: UpdateRequestBodySchema,
			handler: async ({ params, body }) => {
				const id = params.id;

				if (!isValidRouteId(id)) {
					return { status: 400, body: { code: "requests.id_required", error: "Missing request ID." } };
				}

				if (!(isRecord(body) && isRequestStatus(body.status))) {
					return { status: 400, body: { code: "requests.invalid_status", error: "Invalid request status." } };
				}
				const notes = typeof body.notes === "string" ? body.notes : undefined;
				if (notes !== undefined && notes.length > MAX_TEXT_CHARS) {
					return { status: 400, body: { code: "requests.invalid_request", error: "Notes are too long." } };
				}

				try {
					const updated = await manager.updateRequestStatus(id, body.status, notes);
					notifyChange({ action: "updated", requestId: id });
					return {
						body: {
							success: true,
							request: updated,
						},
					};
				} catch (err: unknown) {
					if (err instanceof RequestNotFoundError) {
						return { status: 404, body: { code: "requests.not_found", error: "Request not found." } };
					}

					host.logger.error("Failed to update the request", err, { requestId: id });
					return { status: 500, body: { code: "requests.update_failed", error: "Failed to update the request." } };
				}
			},
		});

		// 11. HTTP route: DELETE /requests/:id - cancel / delete a request
		await host.routes.register({
			method: "DELETE",
			path: "/requests/:id",
			access: "user",
			params: RouteIdParamsSchema,
			handler: async ({ params, user }) => {
				const id = params.id;
				if (!isValidRouteId(id)) {
					return { status: 400, body: { code: "requests.id_required", error: "Missing request ID." } };
				}

				const isAdmin = user.role === "admin";
				const userId = user.id;

				try {
					await manager.deleteRequest(id, userId, isAdmin);
					notifyChange({ action: "deleted", requestId: id });
					return {
						body: {
							success: true,
							message: "The request was deleted.",
						},
					};
				} catch (err: unknown) {
					if (err instanceof RequestNotFoundError) {
						return { status: 404, body: { code: "requests.not_found", error: "Request not found." } };
					}
					if (err instanceof RequestPermissionError) {
						return { status: 403, body: { code: "requests.forbidden", error: "You cannot delete another user's request." } };
					}

					host.logger.error("Failed to delete the request", err, { requestId: id });
					return { status: 500, body: { code: "requests.delete_failed", error: "Failed to delete the request." } };
				}
			},
		});

		// 12. Listen for a file being added / becoming ready in the library
		host.events.on("media.file.ready", async (event) => {
			host.logger.debug("Received media.file.ready event, checking requests match", {
				metadataId: event.metadataId,
			});

			try {
				const fulfilled = await checker.checkMetadata(event.metadataId);
				if (fulfilled > 0) {
					host.logger.info(`Fulfilled ${fulfilled} media requests via media.file.ready event`, {
						metadataId: event.metadataId,
					});
					notifyChange({ action: "available", metadataId: event.metadataId });
				}
			} catch (err) {
				host.logger.error("Error checking media requests on media.file.ready event", err);
			}
		});
	},
});
