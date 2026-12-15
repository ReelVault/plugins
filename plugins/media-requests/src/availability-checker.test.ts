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
}

interface MarkedAvailable {
	requestId: string;
	metadataId?: string;
}

interface HostOptions {
	/** Simulates a host that ignores `offset` and always returns the first page. */
	readonly ignoreOffset?: boolean;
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
