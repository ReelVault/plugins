import type { PluginUiHost } from "@reelvault/sdk/ui";

import type { Translator } from "./i18n";

const DIGITS_ONLY = /^\d+$/;
const TRAILING_SLASHES = /\/+$/;

export interface StatusResponse {
	configured: boolean;
	language: string;
	cacheHours: number;
}

export interface CollectionPart {
	tmdbId: number;
	title: string;
	originalTitle: string | null;
	releaseDate: string | null;
	posterUrl: string | null;
	status: "owned" | "no-file" | "missing";
	metadataId: string | null;
	localTitle: string | null;
}

export interface CollectionGapsResponse {
	collection: {
		tmdbId: number;
		name: string;
		overview: string | null;
		posterUrl: string | null;
		backdropUrl: string | null;
		partCount: number;
		ownedCount: number;
		missingCount: number;
		incomplete: boolean;
		fetchedAt: string;
		cached: boolean;
	};
	parts: CollectionPart[];
}

/** A library collection reduced to the TMDB collection id the plugin route needs. */
export interface LocalTmdbCollection {
	id: string;
	name: string;
	tmdbId: number;
	metadataCount: number;
}

/** Raised when the core `/v1/collections` request cannot produce a usable list. */
export class LocalCollectionsError extends Error {
	constructor() {
		super("Failed to load local collections");
		this.name = "LocalCollectionsError";
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readErrorCode(error: unknown, depth = 0): string | undefined {
	if (!isRecord(error) || depth > 2) return undefined;
	const direct = error.code;
	if (typeof direct === "string" && direct.length > 0) return direct;
	for (const key of ["error", "body", "cause"]) {
		const nested = readErrorCode(error[key], depth + 1);
		if (nested) return nested;
	}
	return undefined;
}

/** Maps stable backend error codes to localized, user-facing text. */
export function describeApiError(error: unknown, t: Translator): string {
	const code = readErrorCode(error) ?? "";
	switch (code) {
		case "collection-gaps.api_key_missing":
			return t("errorApiKeyMissing");
		case "collection-gaps.tmdb_auth_failed":
			return t("errorAuth");
		case "collection-gaps.tmdb_not_found":
			return t("errorNotFound");
		case "collection-gaps.tmdb_unavailable":
			return t("errorUnavailable");
		case "collection-gaps.invalid_tmdb_id":
			return t("errorInvalidId");
		default:
			return t("errorGeneric");
	}
}

function parseLocalCollection(row: unknown): LocalTmdbCollection | null {
	if (!isRecord(row) || typeof row.name !== "string") return null;
	let id = "";
	if (typeof row.id === "string") id = row.id;
	else if (typeof row.id === "number") id = String(row.id);
	if (!id) return null;
	const metadataCount = typeof row.metadataCount === "number" && Number.isFinite(row.metadataCount) ? row.metadataCount : 0;
	const providers = Array.isArray(row.providers) ? row.providers : [];
	for (const provider of providers) {
		if (!isRecord(provider) || provider.name !== "tmdb" || provider.entityType !== "collection") continue;
		const externalId = provider.externalId;
		let tmdbId = Number.NaN;
		if (typeof externalId === "number") tmdbId = externalId;
		else if (typeof externalId === "string" && DIGITS_ONLY.test(externalId)) tmdbId = Number(externalId);
		if (!Number.isSafeInteger(tmdbId) || tmdbId <= 0) continue;
		return { id, name: row.name, tmdbId, metadataCount };
	}
	return null;
}

const PAGE_SIZE = 100;
const MAX_PAGES = 100;

/** Reads every collection page, keeping the largest local row per TMDB id. */
export async function fetchLocalCollections(apiBaseUrl: string, signal?: AbortSignal): Promise<LocalTmdbCollection[]> {
	const collections = new Map<number, LocalTmdbCollection>();
	for (let page = 1; page <= MAX_PAGES; page++) {
		const params = new URLSearchParams({
			minItems: "1",
			limit: String(PAGE_SIZE),
			page: String(page),
			sortBy: "name",
			sortOrder: "asc",
			fields: "id,name,providers,metadataCount",
		});
		let response: Response;
		try {
			const init: RequestInit = { credentials: "include", headers: { Accept: "application/json" }, signal };
			response = await fetch(`${apiBaseUrl}/v1/collections?${params.toString()}`, init); // check-plugin: allow same-origin core collections list; no plugin host API lists collections
		} catch {
			throw new LocalCollectionsError();
		}
		if (!response.ok) throw new LocalCollectionsError();
		let body: unknown;
		try {
			body = await response.json();
		} catch {
			throw new LocalCollectionsError();
		}
		if (!isRecord(body)) throw new LocalCollectionsError();
		const rows = Array.isArray(body.data) ? body.data : [];
		for (const row of rows) {
			const collection = parseLocalCollection(row);
			if (!collection) continue;
			const existing = collections.get(collection.tmdbId);
			if (!existing || collection.metadataCount > existing.metadataCount) {
				collections.set(collection.tmdbId, collection);
			}
		}
		const reported = body.totalPages;
		const totalPages = typeof reported === "number" && Number.isFinite(reported) ? Math.max(1, Math.floor(reported)) : page;
		if (page >= totalPages) break;
	}
	return [...collections.values()];
}

export interface CollectionGapsApi {
	status(): Promise<StatusResponse>;
	gaps(tmdbId: number, refresh?: boolean): Promise<CollectionGapsResponse>;
	localCollections(signal?: AbortSignal): Promise<LocalTmdbCollection[]>;
}

export function createApi(host: PluginUiHost): CollectionGapsApi {
	const baseUrl = host.context.apiBaseUrl.replace(TRAILING_SLASHES, "");
	const call = host.api.call.bind(host.api);
	return {
		status: () => call<StatusResponse>("/collection-gaps/status"),
		gaps: (tmdbId, refresh = false) =>
			call<CollectionGapsResponse>(
				`/collection-gaps/collections/${encodeURIComponent(tmdbId)}/gaps`,
				refresh ? { query: { refresh: "true" } } : undefined,
			),
		localCollections: (signal) => fetchLocalCollections(baseUrl, signal),
	};
}
