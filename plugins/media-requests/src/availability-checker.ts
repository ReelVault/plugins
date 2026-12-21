import type { MetadataAvailability, PluginHost, ProviderMediaType } from "@reelvault/sdk/plugin";

import type { MediaRequest } from "../types";
import type { RequestsManager } from "./requests-manager";

/** Statuses a request can sit in while still waiting for the library. */
const ACTIVE_STATUSES: ReadonlySet<MediaRequest["status"]> = new Set(["pending", "approved", "in_progress"]);

/** Host page size for the library scan; the host caps one page at 10,000 files. */
const MEDIA_PAGE_SIZE = 1_000;

const WORD_CHAR = /[\p{L}\p{N}]/u;
const YEAR_PATTERN = /(?:19|20)\d{2}/g;

/** Provider namespace a request should be matched against, based on the ids it carries. */
function providerNamespace(request: MediaRequest): string | undefined {
	if (request.providerId) return request.providerId;
	if (request.tmdbId) return "tmdb";
	if (request.imdbId) return "imdb";
	return undefined;
}

/** Lowercase with separators collapsed to spaces — release names break words with `. _ -`. */
function normalizeForMatch(value: string): string {
	return value
		.toLowerCase()
		.replace(/[._\-[\]()]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/** Whole-phrase containment bounded by non-word chars, so "alien" never matches "alien nation". */
function containsPhrase(haystack: string, needle: string): boolean {
	if (!needle) return false;
	let start = haystack.indexOf(needle);
	while (start !== -1) {
		const before = start === 0 ? "" : haystack[start - 1];
		const end = start + needle.length;
		const after = end >= haystack.length ? "" : haystack[end];
		if (!((before && WORD_CHAR.test(before)) || (after && WORD_CHAR.test(after)))) return true;
		start = haystack.indexOf(needle, start + 1);
	}
	return false;
}

/** A request prepared for file-name matching, with its title normalized once. */
interface PreparedRequest {
	request: MediaRequest;
	normalizedTitle: string;
	year?: number;
}

/**
 * File-name match for id-less (legacy) requests: whole-phrase title containment,
 * guarded by the release year when both sides carry one. A file whose host-reported
 * kind contradicts the request's media type never matches: a movie file must not
 * fulfil a tv_show request (its files arrive as episodes) with the same title.
 */
function preparedRequestMatchesFile(
	prepared: PreparedRequest,
	normalizedFileName: string,
	fileMediaType: "movie" | "episode" | undefined,
): boolean {
	if (!prepared.normalizedTitle) return false;
	const expectedFileType = prepared.request.mediaType === "movie" ? "movie" : "episode";
	if (fileMediaType !== undefined && fileMediaType !== expectedFileType) return false;
	if (!containsPhrase(normalizedFileName, prepared.normalizedTitle)) return false;
	if (!prepared.year) return true;
	const years = normalizedFileName.match(YEAR_PATTERN);
	return !years || years.includes(String(prepared.year));
}

export class AvailabilityChecker {
	private readonly host: PluginHost;
	private readonly manager: RequestsManager;

	constructor(host: PluginHost, manager: RequestsManager) {
		this.host = host;
		this.manager = manager;
	}

	/**
	 * Checks newly scanned/identified metadata against all active requests.
	 */
	// No explicit return annotation: biome's noMisleadingReturnType misflags the
	// literal-zero early returns and demands a bogus `0 | 0 | 0` union.
	async checkMetadata(metadataId: string) {
		let fulfilledCount = 0;
		if (!metadataId) return fulfilledCount;

		const metadata = await this.host.metadata.get(metadataId);
		if (!metadata?.title) return fulfilledCount;

		const activeRequests = (await this.manager.getAllRequests()).filter((r) => ACTIVE_STATUSES.has(r.status));

		if (activeRequests.length === 0) return fulfilledCount;

		const metaTitleNormalized = metadata.title.trim().toLowerCase();
		const metaYear = metadata.releaseDate ? new Date(metadata.releaseDate).getFullYear() : undefined;

		for (const req of activeRequests) {
			const reqTitleNormalized = req.title.trim().toLowerCase();
			const providerId = providerNamespace(req);
			const externalId = req.externalId ?? req.tmdbId ?? req.imdbId;
			let isMatch = false;

			// Match by provider external ids, within the same media type: providers reuse
			// numeric ids between movies and shows (and seasons), so an id alone is ambiguous.
			if (
				providerId &&
				externalId &&
				metadata.externalIds.some(
					(identity) => identity.providerId === providerId && identity.externalId === externalId && identity.entityType === req.mediaType,
				)
			) {
				isMatch = true;
			} else if (metaTitleNormalized === reqTitleNormalized && metadata.type === req.mediaType) {
				// Direct title match, within the same media type: a movie and a
				// series sharing a title (e.g. "Fargo") are different requests.
				if (!(req.year && metaYear) || req.year === metaYear) {
					isMatch = true;
				}
			}

			if (isMatch) {
				await this.manager.markAsAvailable(req, metadataId);
				fulfilledCount++;
			}
		}

		return fulfilledCount;
	}

	/**
	 * Synchronizes all active requests against the current library: exact
	 * external-id lookups first, then whole-phrase file-name matching for
	 * legacy requests that carry no provider ids.
	 */
	async syncAllRequests(): Promise<{ checked: number; fulfilled: number }> {
		const activeRequests = (await this.manager.getAllRequests()).filter((r) => ACTIVE_STATUSES.has(r.status));

		this.host.logger.info(`Starting synchronization of ${activeRequests.length} media requests`);
		let fulfilled = 0;

		const unresolved: MediaRequest[] = [];
		for (const request of activeRequests) {
			const providerId = providerNamespace(request);
			const externalId = request.externalId ?? request.tmdbId ?? request.imdbId;
			if (!(providerId && externalId)) {
				unresolved.push(request);
				continue;
			}
			const match = await this.findLibraryEntry(providerId, externalId, request.mediaType);
			if (match?.hasFiles && match.metadataId) {
				await this.manager.markAsAvailable(request, match.metadataId);
				fulfilled++;
			} else {
				unresolved.push(request);
			}
		}

		if (unresolved.length > 0) {
			// Normalize each title once, not once per (request, file) pair.
			const prepared: PreparedRequest[] = unresolved.map((request) => ({
				request,
				normalizedTitle: normalizeForMatch(request.title),
				year: request.year,
			}));
			fulfilled += await this.matchByFileName(prepared);
		}

		return {
			checked: activeRequests.length,
			fulfilled,
		};
	}

	/**
	 * Matches prepared legacy requests against library file names, removing
	 * each prepared entry as it is fulfilled. The host returns at most one
	 * bounded page per call, so page through the whole library until a short
	 * page ends it; stop early once every request has matched, and stop if a
	 * host that ignores `offset` repeats a page.
	 */
	private async matchByFileName(prepared: PreparedRequest[]): Promise<number> {
		let fulfilled = 0;
		let offset = 0;
		const seenPageStarts = new Set<string>();
		while (prepared.length > 0) {
			const files = await this.host.media.listAllMediaFiles({ limit: MEDIA_PAGE_SIZE, offset });
			if (files.length === 0) break;
			const pageStart = files[0]?.mediaFileId;
			if (pageStart !== undefined && seenPageStarts.has(pageStart)) {
				this.host.logger.warn("Media file paging repeated a page; stopping the library scan", { offset });
				break;
			}
			if (pageStart !== undefined) seenPageStarts.add(pageStart);
			for (const file of files) {
				if (prepared.length === 0) break;
				const normalizedFileName = normalizeForMatch(file.fileName);
				const index = prepared.findIndex((candidate) => preparedRequestMatchesFile(candidate, normalizedFileName, file.mediaType));
				if (index === -1) continue;
				const request = prepared[index]?.request;
				if (!request) continue;
				const media = await this.host.media.get(file.mediaFileId);
				const metadataId = media?.metadataId;
				// Belt and braces for hosts whose file kind is unstated: when the
				// matched file's title resolves, its canonical type must agree too.
				if (metadataId && !(await this.metadataTypeAgrees(metadataId, request))) continue;
				await this.manager.markAsAvailable(request, metadataId);
				prepared.splice(index, 1);
				fulfilled++;
			}
			offset += files.length;
			if (files.length < MEDIA_PAGE_SIZE) break;
		}

		return fulfilled;
	}

	/** True when the metadata item is absent/unresolvable (nothing to contradict) or its type is the request's type. */
	private async metadataTypeAgrees(metadataId: string, request: MediaRequest): Promise<boolean> {
		if (typeof this.host.metadata.get !== "function") return true;
		try {
			const metadata = await this.host.metadata.get(metadataId);

			return metadata === null || metadata.type === request.mediaType;
		} catch (error) {
			this.host.logger.warn("Metadata type lookup failed during request sync", { metadataId, error });

			return true;
		}
	}

	private async findLibraryEntry(
		providerId: string,
		externalId: string,
		mediaType: ProviderMediaType,
	): Promise<MetadataAvailability | null> {
		try {
			return await this.host.metadata.findByExternalId(providerId, externalId, mediaType);
		} catch (error) {
			this.host.logger.warn("Library lookup failed during request sync", { providerId, externalId, error });
			return null;
		}
	}
}
