import { describe, expect, test } from "bun:test";

import type { PluginHost } from "@reelvault/sdk/plugin";

import type { MediaRequest } from "../types";
import { AvailabilityChecker } from "./availability-checker";
import type { RequestsManager } from "./requests-manager";

function makeRequest(title: string, overrides: Partial<MediaRequest> = {}): MediaRequest {
	return {
		id: `req-${title}`,
		title,
		mediaType: "movie",
		requestedBy: { userId: "user-1" },
		status: "pending",
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		...overrides,
	};
}

interface TestFile {
	mediaFileId: string;
	fileName: string;
	metadataId?: string;
	/** File kind as the host reports it; omitted when the host does not say. */
	mediaType?: "movie" | "episode";
}

interface TestMetadata {
	readonly type: "movie" | "tv_show";
	readonly title: string;
	readonly releaseDate?: string;
	readonly externalIds?: Array<{ providerId: string; entityType: "movie" | "tv_show" | "season"; externalId: string }>;
}

interface MarkedAvailable {
	requestId: string;
	metadataId?: string;
}

interface HostOptions {
	/** Simulates a host that ignores `offset` and always returns the first page. */
	readonly ignoreOffset?: boolean;
	/** Metadata items `host.metadata.get` resolves, by id; unknown ids resolve to null. */
	readonly metadataItems?: Readonly<Record<string, TestMetadata>>;
	/** Metadata ids whose lookup rejects instead of resolving. */
	readonly metadataGetErrorIds?: readonly string[];
}

function makeChecker(
	requests: MediaRequest[],
	files: TestFile[],
	hostOptions: HostOptions = {},
): { checker: AvailabilityChecker; marked: MarkedAvailable[]; pageOffsets: number[] } {
	const marked: MarkedAvailable[] = [];
	const pageOffsets: number[] = [];
	const manager = {
		getAllRequests: () => Promise.resolve(requests),
		markAsAvailable: (request: MediaRequest, metadataId?: string) => {
			marked.push({ requestId: request.id, metadataId });
			return Promise.resolve();
		},
	} as unknown as RequestsManager;
	const host = {
		logger: {
			info: () => undefined,
			warn: () => undefined,
		},
		metadata: {
			get: (metadataId: string) => {
				if (hostOptions.metadataGetErrorIds?.includes(metadataId)) return Promise.reject(new Error("metadata lookup failed"));
				const item = hostOptions.metadataItems?.[metadataId];

				return Promise.resolve(item ? { id: metadataId, externalIds: [], contentRating: null, ...item } : null);
			},
			findByExternalId: () => Promise.resolve(null),
		},
		media: {
			listAllMediaFiles: (options?: { limit?: number; offset?: number }) => {
				const requestedOffset = options?.offset ?? 0;
				pageOffsets.push(requestedOffset);
				const offset = hostOptions.ignoreOffset ? 0 : requestedOffset;
				// One unpaged call returns at most one bounded page (1,000 here,
				// the checker's page size), never the whole fixture.
				return Promise.resolve(files.slice(offset, offset + (options?.limit ?? 1_000)));
			},
			get: (mediaFileId: string) => {
				const file = files.find((candidate) => candidate.mediaFileId === mediaFileId);
				return Promise.resolve(file?.metadataId ? { metadataId: file.metadataId } : null);
			},
		},
	} as unknown as PluginHost;
	return { checker: new AvailabilityChecker(host, manager), marked, pageOffsets };
}

describe("checkMetadata title matching", () => {
	test("does not fulfil a tv_show request from a same-title movie metadata item", async () => {
		const request = makeRequest("Fargo", { id: "fargo-tv", mediaType: "tv_show", year: 1996 });
		const { checker, marked } = makeChecker([request], [], {
			metadataItems: { "meta-movie": { type: "movie", title: "Fargo", releaseDate: "1996-03-08" } },
		});

		expect(await checker.checkMetadata("meta-movie")).toBe(0);
		expect(marked).toEqual([]);
	});

	test("fulfils a tv_show request from a same-title tv_show metadata item", async () => {
		const request = makeRequest("Fargo", { id: "fargo-tv", mediaType: "tv_show", year: 1996 });
		const { checker, marked } = makeChecker([request], [], {
			metadataItems: { "meta-tv": { type: "tv_show", title: "Fargo", releaseDate: "1996-03-08" } },
		});

		expect(await checker.checkMetadata("meta-tv")).toBe(1);
		expect(marked).toEqual([{ requestId: "fargo-tv", metadataId: "meta-tv" }]);
	});
});

describe("checkMetadata external-id matching", () => {
	test("matches a provider external id only when its entity type agrees with the request media type", async () => {
		const movieRequest = makeRequest("Shared Id", {
			id: "movie-request",
			mediaType: "movie",
			providerId: "tmdb",
			externalId: "1396",
		});
		const tvRequest = makeRequest("Different Show Title", {
			id: "tv-request",
			mediaType: "tv_show",
			providerId: "tmdb",
			externalId: "1396",
		});
		const movieMetadata = {
			"meta-show": {
				type: "tv_show" as const,
				title: "Shared Id Show",
				externalIds: [{ providerId: "tmdb", entityType: "tv_show" as const, externalId: "1396" }],
			},
		};

		const movieCheck = makeChecker([movieRequest], [], { metadataItems: movieMetadata });
		expect(await movieCheck.checker.checkMetadata("meta-show")).toBe(0);
		expect(movieCheck.marked).toEqual([]);

		const tvCheck = makeChecker([tvRequest], [], { metadataItems: movieMetadata });
		expect(await tvCheck.checker.checkMetadata("meta-show")).toBe(1);
		expect(tvCheck.marked).toEqual([{ requestId: "tv-request", metadataId: "meta-show" }]);

		const movieIdentityMetadata = {
			"meta-movie": {
				type: "movie" as const,
				title: "Another Movie Title",
				externalIds: [{ providerId: "tmdb", entityType: "movie" as const, externalId: "1396" }],
			},
		};
		const movieIdentityCheck = makeChecker([movieRequest], [], { metadataItems: movieIdentityMetadata });
		expect(await movieIdentityCheck.checker.checkMetadata("meta-movie")).toBe(1);
		expect(movieIdentityCheck.marked).toEqual([{ requestId: "movie-request", metadataId: "meta-movie" }]);

		// A season identity with the same provider id never fulfils a title request either.
		const seasonMetadata = {
			"meta-season": {
				type: "movie" as const,
				title: "Different Title",
				externalIds: [{ providerId: "tmdb", entityType: "season" as const, externalId: "1396" }],
			},
		};
		const movieSeasonCheck = makeChecker([movieRequest], [], { metadataItems: seasonMetadata });
		expect(await movieSeasonCheck.checker.checkMetadata("meta-season")).toBe(0);
		expect(movieSeasonCheck.marked).toEqual([]);
	});
});

describe("syncAllRequests file-name matching", () => {
	test("matches a whole-phrase title in a release file name, guarded by the year", async () => {
		const request = makeRequest("Alien", { id: "alien-1979", year: 1979 });
		const { checker, marked } = makeChecker(
			[request],
			[{ mediaFileId: "file-1", fileName: "Alien.1979.1080p.BluRay.mkv", metadataId: "meta-1" }],
		);

		const result = await checker.syncAllRequests();

		expect(result).toEqual({ checked: 1, fulfilled: 1 });
		expect(marked).toEqual([{ requestId: "alien-1979", metadataId: "meta-1" }]);
	});

	test("does not match when the file name carries a different year", async () => {
		const request = makeRequest("Alien", { id: "alien-1979", year: 1979 });
		const { checker, marked } = makeChecker([request], [{ mediaFileId: "file-1", fileName: "Alien.1986.1080p.mkv", metadataId: "meta-1" }]);

		const result = await checker.syncAllRequests();

		expect(result).toEqual({ checked: 1, fulfilled: 0 });
		expect(marked).toEqual([]);
	});

	test("does not match a longer title against a shorter file name", async () => {
		const request = makeRequest("Alien Nation", { id: "alien-nation" });
		const { checker, marked } = makeChecker([request], [{ mediaFileId: "file-1", fileName: "Alien.1979.1080p.mkv", metadataId: "meta-1" }]);

		const result = await checker.syncAllRequests();

		expect(result).toEqual({ checked: 1, fulfilled: 0 });
		expect(marked).toEqual([]);
	});

	test("does not match when the title is only part of a larger word", async () => {
		const request = makeRequest("Alien", { id: "alien" });
		const { checker, marked } = makeChecker(
			[request],
			[{ mediaFileId: "file-1", fileName: "AlienNation.1979.1080p.mkv", metadataId: "meta-1" }],
		);

		const result = await checker.syncAllRequests();

		expect(result).toEqual({ checked: 1, fulfilled: 0 });
		expect(marked).toEqual([]);
	});

	test("pages past the first host page to match a legacy request on a later page", async () => {
		const request = makeRequest("Alien", { id: "alien-late", year: 1979 });
		// One full checker page (1,000 files) of non-matching fillers, then the
		// only match as the first entry of the second page.
		const filler: TestFile[] = Array.from({ length: 1_000 }, (_, index) => ({
			mediaFileId: `filler-${index}`,
			fileName: `Other.Title.${index}.mkv`,
		}));
		const { checker, marked, pageOffsets } = makeChecker(
			[request],
			[...filler, { mediaFileId: "file-late", fileName: "Alien.1979.1080p.BluRay.mkv", metadataId: "meta-late" }],
		);

		const result = await checker.syncAllRequests();

		expect(result).toEqual({ checked: 1, fulfilled: 1 });
		expect(marked).toEqual([{ requestId: "alien-late", metadataId: "meta-late" }]);
		expect(pageOffsets).toEqual([0, 1_000]);
	});

	test("stops paging when a host ignores offset and repeats the first page", async () => {
		const request = makeRequest("Alien", { id: "alien-late", year: 1979 });
		const filler: TestFile[] = Array.from({ length: 1_000 }, (_, index) => ({
			mediaFileId: `filler-${index}`,
			fileName: `Other.Title.${index}.mkv`,
		}));
		const { checker, marked, pageOffsets } = makeChecker(
			[request],
			[...filler, { mediaFileId: "file-late", fileName: "Alien.1979.1080p.BluRay.mkv", metadataId: "meta-late" }],
			{ ignoreOffset: true },
		);

		const result = await checker.syncAllRequests();

		expect(result).toEqual({ checked: 1, fulfilled: 0 });
		expect(marked).toEqual([]);
		expect(pageOffsets).toEqual([0, 1_000]);
	});

	test("does not fulfil a tv_show request from a movie file, but does from an episode file", async () => {
		const request = makeRequest("Fargo", { id: "fargo-tv", mediaType: "tv_show", year: 1996 });
		const metadataItems = { "meta-movie": { type: "movie" as const, title: "Fargo", releaseDate: "1996-03-08" } };

		const movieFile = makeChecker(
			[request],
			[{ mediaFileId: "file-1", fileName: "Fargo.1996.mkv", metadataId: "meta-movie", mediaType: "movie" }],
			{ metadataItems },
		);
		expect(await movieFile.checker.syncAllRequests()).toEqual({ checked: 1, fulfilled: 0 });
		expect(movieFile.marked).toEqual([]);

		const episodeFile = makeChecker(
			[request],
			[{ mediaFileId: "file-2", fileName: "Fargo.1996.S01E01.mkv", metadataId: "meta-movie", mediaType: "episode" }],
			{ metadataItems: { "meta-movie": { type: "tv_show" as const, title: "Fargo", releaseDate: "1996-03-08" } } },
		);
		expect(await episodeFile.checker.syncAllRequests()).toEqual({ checked: 1, fulfilled: 1 });
		expect(episodeFile.marked).toEqual([{ requestId: "fargo-tv", metadataId: "meta-movie" }]);
	});

	test("rejects a matched file whose metadata type contradicts the request when the file kind is unstated", async () => {
		const request = makeRequest("Fargo", { id: "fargo-tv", mediaType: "tv_show", year: 1996 });
		const { checker, marked } = makeChecker([request], [{ mediaFileId: "file-1", fileName: "Fargo.1996.mkv", metadataId: "meta-movie" }], {
			metadataItems: { "meta-movie": { type: "movie", title: "Fargo", releaseDate: "1996-03-08" } },
		});

		expect(await checker.syncAllRequests()).toEqual({ checked: 1, fulfilled: 0 });
		expect(marked).toEqual([]);
	});

	test("keeps the file match when the metadata type lookup fails", async () => {
		const request = makeRequest("Fargo", { id: "fargo-tv", mediaType: "tv_show", year: 1996 });
		const { checker, marked } = makeChecker(
			[request],
			[{ mediaFileId: "file-1", fileName: "Fargo.1996.S01E01.mkv", metadataId: "meta-broken" }],
			{ metadataGetErrorIds: ["meta-broken"] },
		);

		expect(await checker.syncAllRequests()).toEqual({ checked: 1, fulfilled: 1 });
		expect(marked).toEqual([{ requestId: "fargo-tv", metadataId: "meta-broken" }]);
	});

	test("first matching request wins per file, and each request is fulfilled once", async () => {
		const first = makeRequest("Alien", { id: "first" });
		const second = makeRequest("Alien", { id: "second" });
		const { checker, marked } = makeChecker(
			[first, second],
			[
				{ mediaFileId: "file-1", fileName: "Alien.1979.1080p.mkv", metadataId: "meta-1" },
				{ mediaFileId: "file-2", fileName: "Other.Title.2001.mkv", metadataId: "meta-2" },
				{ mediaFileId: "file-3", fileName: "Alien.Directors.Cut.1979.mkv", metadataId: "meta-3" },
			],
		);

		const result = await checker.syncAllRequests();

		expect(result).toEqual({ checked: 2, fulfilled: 2 });
		expect(marked).toEqual([
			{ requestId: "first", metadataId: "meta-1" },
			{ requestId: "second", metadataId: "meta-3" },
		]);
	});
});
