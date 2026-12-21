import type { PluginFetch } from "@reelvault/sdk/plugin";

import type { TmdbCollection, TmdbCollectionPart } from "./collection-gaps.types";

const TMDB_API_BASE = "https://api.themoviedb.org/3";
const TMDB_IMAGE_BASE = "https://image.tmdb.org/t/p";
const REQUEST_TIMEOUT_MS = 10_000;
const RELEASE_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export type TmdbCollectionsErrorCode = "not_found" | "auth_failed" | "unavailable";

/** A stable TMDB failure; `status` is the HTTP status when TMDB sent one. */
export class TmdbCollectionsError extends Error {
	readonly code: TmdbCollectionsErrorCode;
	readonly status: number | undefined;

	constructor(code: TmdbCollectionsErrorCode, status?: number) {
		super(code);
		this.name = "TmdbCollectionsError";
		this.code = code;
		this.status = status;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositiveId(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function nullableString(value: unknown): string | null {
	return typeof value === "string" && value !== "" ? value : null;
}

function imageUrl(path: unknown, size: "w500" | "w780"): string | null {
	if (typeof path !== "string" || path.trim() === "") return null;
	const normalized = path.startsWith("/") ? path : `/${path}`;
	return `${TMDB_IMAGE_BASE}/${size}${normalized}`;
}

function parsePart(value: unknown): TmdbCollectionPart | null {
	if (!(isRecord(value) && isPositiveId(value.id) && typeof value.title === "string")) return null;

	const releaseDate = typeof value.release_date === "string" && RELEASE_DATE_PATTERN.test(value.release_date) ? value.release_date : null;

	return {
		tmdbId: value.id,
		title: value.title,
		originalTitle: nullableString(value.original_title),
		releaseDate,
		posterUrl: imageUrl(value.poster_path, "w500"),
	};
}

function parseCollection(payload: unknown, requestedId: number): TmdbCollection {
	if (!isRecord(payload)) throw new TmdbCollectionsError("unavailable");

	const parts = Array.isArray(payload.parts)
		? payload.parts.map(parsePart).filter((part): part is TmdbCollectionPart => part !== null)
		: [];

	return {
		tmdbId: isPositiveId(payload.id) ? payload.id : requestedId,
		name: typeof payload.name === "string" ? payload.name : "",
		overview: nullableString(payload.overview),
		posterUrl: imageUrl(payload.poster_path, "w500"),
		backdropUrl: imageUrl(payload.backdrop_path, "w780"),
		parts,
	};
}

/** Guards the normalized shape read back from persistent storage. */
export function isTmdbCollection(value: unknown): value is TmdbCollection {
	return (
		isRecord(value) &&
		isPositiveId(value.tmdbId) &&
		typeof value.name === "string" &&
		(value.overview === null || typeof value.overview === "string") &&
		(value.posterUrl === null || typeof value.posterUrl === "string") &&
		(value.backdropUrl === null || typeof value.backdropUrl === "string") &&
		Array.isArray(value.parts) &&
		value.parts.every(
			(part: unknown) =>
				isRecord(part) &&
				isPositiveId(part.tmdbId) &&
				typeof part.title === "string" &&
				(part.originalTitle === null || typeof part.originalTitle === "string") &&
				(part.releaseDate === null || typeof part.releaseDate === "string") &&
				(part.posterUrl === null || typeof part.posterUrl === "string"),
		)
	);
}

export class TmdbCollectionsClient {
	private readonly apiKey: string;
	private readonly language: string;
	private readonly fetcher: PluginFetch;

	constructor(apiKey: string, language: string, fetcher: PluginFetch) {
		this.apiKey = apiKey.trim();
		this.language = language;
		this.fetcher = fetcher;
	}

	private getHeaders(): Record<string, string> {
		const headers: Record<string, string> = { Accept: "application/json" };
		if (this.apiKey.startsWith("ey")) headers.Authorization = `Bearer ${this.apiKey}`;
		return headers;
	}

	private getUrl(tmdbId: number): string {
		const url = new URL(`${TMDB_API_BASE}/collection/${tmdbId}`);
		url.searchParams.set("language", this.language);
		if (!this.apiKey.startsWith("ey")) url.searchParams.set("api_key", this.apiKey);
		return url.toString();
	}

	async fetchCollection(tmdbId: number): Promise<TmdbCollection> {
		let response: Response;
		try {
			response = await this.fetcher(this.getUrl(tmdbId), {
				headers: this.getHeaders(),
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
		} catch {
			throw new TmdbCollectionsError("unavailable");
		}

		if (response.status === 404) throw new TmdbCollectionsError("not_found", 404);
		if (response.status === 401 || response.status === 403) throw new TmdbCollectionsError("auth_failed", response.status);
		if (!response.ok) throw new TmdbCollectionsError("unavailable", response.status);

		let payload: unknown;
		try {
			payload = await response.json();
		} catch {
			throw new TmdbCollectionsError("unavailable", response.status);
		}

		return parseCollection(payload, tmdbId);
	}
}
