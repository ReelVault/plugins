import {
	type Cast,
	type Crew,
	type Genre,
	isJwt,
	type Keyword,
	type Language,
	type ProductionCompany,
	TMDB,
	TMDBError,
} from "@lorenzopant/tmdb";
import type { PluginFetch, ProviderPersonGender } from "@reelvault/sdk/plugin";

const TMDB_API_BASE = "https://api.themoviedb.org/3";

/** The library's unexported transport client, reached through each endpoint group. */
interface TmdbTransportClient {
	execute(method: string, endpoint: string, params?: Record<string, unknown>, body?: Record<string, unknown>): Promise<unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTmdbTransportClient(value: unknown): value is TmdbTransportClient {
	return isRecord(value) && typeof value.execute === "function";
}

function serializeParamValue(value: unknown): string {
	if (typeof value === "string") return value;
	if (value === null) return "null";
	if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
	if (Array.isArray(value)) return value.map((item) => serializeParamValue(item)).join(",");
	throw new TypeError("Unsupported TMDB query parameter value");
}

function sanitizeNulls(value: unknown): unknown {
	if (value === null) return undefined;
	if (Array.isArray(value)) return value.map((item) => sanitizeNulls(item));
	if (typeof value === "object") {
		const result: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value)) result[key] = sanitizeNulls(item);
		return result;
	}
	return value;
}

async function tmdbErrorFromResponse(response: Response): Promise<TMDBError> {
	let message = response.statusText;
	let statusCode = -1;
	try {
		const data: unknown = await response.json();
		if (isRecord(data)) {
			if (typeof data.status_message === "string" && data.status_message) message = data.status_message;
			if (typeof data.status_code === "number" && data.status_code) statusCode = data.status_code;
		}
	} catch {
		// Keep the HTTP status text when TMDB did not send a JSON error body.
	}
	return new TMDBError(message, response.status, statusCode);
}

/**
 * `@lorenzopant/tmdb` offers no fetch option and its `ApiClient` calls the
 * global fetch, so route every request through the host's guarded fetch by
 * replacing `execute` on the instance's shared transport client. Endpoint,
 * parameter, dedup and language handling stays in the library; this instance
 * is built with no interceptors, logger, retry, rate limit or cache, so the
 * replaced method only reproduces its URL, auth and error handling. It throws
 * instead of leaving global fetch in place if that internal shape changes.
 */
function installGuardedFetch(client: TMDB, apiKey: string, http: PluginFetch): void {
	const holder: unknown = client;
	const candidate: unknown = isRecord(holder) ? holder.client : undefined;
	if (!isTmdbTransportClient(candidate)) {
		throw new Error("TMDB client transport is not overridable; refusing to use the global fetch");
	}
	const transport = candidate;
	transport.execute = async (
		method: string,
		endpoint: string,
		params?: Record<string, unknown>,
		body?: Record<string, unknown>,
	): Promise<unknown> => {
		const url = new URL(`${TMDB_API_BASE}${endpoint}`);
		for (const [key, value] of Object.entries(params ?? {})) {
			if (value !== undefined) url.searchParams.append(key, serializeParamValue(value));
		}
		const bearer = isJwt(apiKey);
		if (!bearer) url.searchParams.append("api_key", apiKey);
		const response = await http(url.toString(), {
			method,
			headers: bearer
				? { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json;charset=utf-8" }
				: { "Content-Type": "application/json;charset=utf-8" },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		if (!response.ok) throw await tmdbErrorFromResponse(response);
		return sanitizeNulls(await response.json());
	};
}

/**
 * TMDB accepts any ISO 639-1 code at runtime, but the SDK types `language` as a
 * closed union. This guard lets configured (arbitrary) language values through
 * while satisfying the SDK's type.
 */
export function toLanguage(value: string): Language {
	return isLanguage(value) ? value : "en-US";
}

function isLanguage(value: string): value is Language {
	return value.trim().length > 0;
}

export class TMDBApi {
	private readonly IMAGE_BASE = "https://image.tmdb.org/t/p/original";
	public client: TMDB;
	public fallbackClient?: TMDB;
	public language: string;
	public fallbackLanguage?: string;
	public searchLanguage: string;

	constructor(apiKey: string, http: PluginFetch, language = "pl-PL", searchLanguage = "en-US", fallbackLanguage = "en-US") {
		this.language = language;
		this.fallbackLanguage = fallbackLanguage;
		this.searchLanguage = searchLanguage;
		this.client = new TMDB(apiKey, { language: toLanguage(language) });
		installGuardedFetch(this.client, apiKey, http);
		// Always build the fallback client: the fallback is relative to the language a
		// REQUEST asks for (a library can ask for `pl` while the config says `en-US`),
		// so comparing with the configured language would silently disable it.
		if (fallbackLanguage) {
			this.fallbackClient = new TMDB(apiKey, { language: toLanguage(fallbackLanguage) });
			installGuardedFetch(this.fallbackClient, apiKey, http);
		}
	}

	getImagePath(path?: string | null): string | undefined {
		return path ? `${this.IMAGE_BASE}${path}` : undefined;
	}

	getGender(gender: number | undefined | null): ProviderPersonGender {
		if (gender === 1) return "female";
		if (gender === 2) return "male";
		return "other";
	}

	castParse(cast: Cast[]) {
		return cast.map((item) => ({
			id: item.id.toString(),
			name: item.name,
			profilePath: this.getImagePath(item.profile_path),
			gender: this.getGender(item.gender),
			popularity: item.popularity,

			role: item.known_for_department,
			character: item.character,
			order: item.order,
		}));
	}

	basicMetadataParse(data: {
		production_companies: ProductionCompany[] | undefined;
		genres: Genre[];
		cast: Cast[];
		crew: Crew[];
		keywords: Keyword[];
	}) {
		return {
			productionCompanies: data.production_companies?.map((c) => ({
				id: c.id.toString(),
				name: c.name,
			})),

			genres: data.genres.map((g) => ({
				id: g.id.toString(),
				name: g.name,
			})),

			cast: this.castParse(data.cast),
			crew: data.crew.map((item) => ({
				id: item.id.toString(),
				name: item.name,
				profilePath: this.getImagePath(item.profile_path),
				gender: this.getGender(item.gender),
				popularity: item.popularity,

				job: item.job,
				department: item.department,
			})),

			keywords: data.keywords.map((k) => ({
				id: k.id.toString(),
				name: k.name,
			})),
		};
	}
}
