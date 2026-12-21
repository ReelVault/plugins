import type { PluginHost, ProviderMediaType } from "@reelvault/sdk/plugin";

import type { MediaRequestsConfig } from "../config";
import type { CreateMediaRequestInput, MediaRequest, MediaRequestStatus, MediaRequestUser, RequestsSummary } from "../types";

/** One key per request, so no single stored value grows with the number of requests. */
const REQUEST_KEY_PREFIX = "media_request_";
/** The ids of every stored request. It is one value, so it is capped at MAX_STORED_REQUESTS. */
const INDEX_KEY = "media_requests_index";
/** Where earlier versions kept every request in one value; moved to per-request keys on first use. */
const LEGACY_LIST_KEY = "requests_list";
/** ~1500 request ids stay under the 64 KiB value limit of the index. */
const MAX_STORED_REQUESTS = 1_500;
/** Requests read per round of storage calls. */
const READ_BATCH_SIZE = 20;

/** The request surface the manager needs: keyed storage, notifications and the logger. */
export type RequestsHost = Pick<PluginHost, "storage" | "notifications" | "logger">;

/** The request conflicts with the active-request limit, an existing request, or the storage cap. */
export class RequestConflictError extends Error {}

/** The request id does not match any stored request. */
export class RequestNotFoundError extends Error {}

/** The caller may not act on this request. */
export class RequestPermissionError extends Error {}

export class RequestsManager {
	private readonly host: RequestsHost;
	private readonly config: MediaRequestsConfig;
	private migration?: Promise<void>;
	/** Writes run one after another, so the limit and dedup checks run against the state they change. */
	private writeQueue: Promise<unknown> = Promise.resolve();

	constructor(host: RequestsHost, config: MediaRequestsConfig) {
		this.host = host;
		this.config = config;
	}

	async getAllRequests(): Promise<MediaRequest[]> {
		return await this.readRequests(await this.readIndex());
	}

	async getRequestById(id: string): Promise<MediaRequest | null> {
		await this.ensureMigrated();
		return (await this.readRequest(id)) ?? null;
	}

	async listRequests(filters?: {
		userId?: string;
		status?: MediaRequestStatus | "all";
		statuses?: MediaRequestStatus[];
		mediaType?: ProviderMediaType | "all";
	}): Promise<MediaRequest[]> {
		let all = await this.getAllRequests();

		if (filters?.userId) {
			all = all.filter((r) => r.requestedBy.userId === filters.userId);
		}
		if (filters?.statuses) {
			const wanted = new Set(filters.statuses);
			all = all.filter((r) => wanted.has(r.status));
		} else if (filters?.status && filters.status !== "all") {
			all = all.filter((r) => r.status === filters.status);
		}
		if (filters?.mediaType && filters.mediaType !== "all") {
			all = all.filter((r) => r.mediaType === filters.mediaType);
		}

		// Sort newest first
		return all.toSorted((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
	}

	async createRequest(input: CreateMediaRequestInput, user: MediaRequestUser): Promise<MediaRequest> {
		const created = await this.serialize(async () => {
			await this.ensureMigrated();
			const ids = await this.readIndex();
			// Read (and sweep stale/corrupt ids from the index) before the cap verdict:
			// dead ids must not count against it and refuse creates into an empty store.
			const all = await this.readRequests(ids);
			if (all.length >= MAX_STORED_REQUESTS) {
				throw new RequestConflictError(`Request storage is full (${MAX_STORED_REQUESTS} requests). Delete old requests first.`);
			}

			// Limit check for non-admin
			const userActiveCount = all.filter(
				(r) => r.requestedBy.userId === user.userId && (r.status === "pending" || r.status === "approved" || r.status === "in_progress"),
			).length;

			if (userActiveCount >= this.config.maxActiveRequestsPerUser) {
				throw new RequestConflictError(
					`Active request limit reached (${this.config.maxActiveRequestsPerUser}). Wait for earlier requests to be fulfilled.`,
				);
			}

			// Deduplication check by provider-namespaced external id, provider-native id, or title+year.
			// An external id only names a title within its provider, so the comparison is keyed by
			// `${providerId}:${externalId}` like every other provider lookup in this plugin.
			const existing = all.find(
				(r) =>
					(input.externalId != null && `${r.providerId ?? ""}:${r.externalId ?? ""}` === `${input.providerId ?? ""}:${input.externalId}`) ||
					(input.tmdbId != null && r.tmdbId === input.tmdbId) ||
					(input.imdbId != null && r.imdbId === input.imdbId) ||
					(r.title.toLowerCase() === input.title.toLowerCase() && r.year === input.year && r.mediaType === input.mediaType),
			);

			if (existing) {
				if (existing.status === "available") {
					throw new RequestConflictError(`"${input.title}" is already marked as available in the library.`);
				}
				throw new RequestConflictError(`A request for this title already exists (status: ${existing.status}).`);
			}

			const now = new Date().toISOString();
			const request: MediaRequest = {
				id: crypto.randomUUID(),
				title: input.title.trim(),
				mediaType: input.mediaType,
				year: input.year,
				tmdbId: input.tmdbId ?? (input.providerId === "tmdb" ? input.externalId : undefined),
				imdbId: input.imdbId,
				providerId: input.providerId,
				externalId: input.externalId,
				posterPath: input.posterPath,
				overview: input.overview,
				requestedBy: {
					userId: user.userId,
					profileId: user.profileId,
					userName: input.requestedByName ?? user.userName,
				},
				status: this.config.autoApprove ? "approved" : "pending",
				notes: input.notes,
				createdAt: now,
				updatedAt: now,
			};

			await this.host.storage.set(this.requestKey(request.id), request);
			await this.host.storage.update(INDEX_KEY, (current) => appendId(current, request.id));

			return request;
		});

		this.host.logger.info("New media request submitted", {
			id: created.id,
			title: created.title,
			status: created.status,
			userId: user.userId,
		});

		return created;
	}

	async updateRequestStatus(id: string, status: MediaRequestStatus, notes?: string): Promise<MediaRequest> {
		const req = await this.serialize(async () => {
			await this.ensureMigrated();
			const stored = await this.host.storage.update(this.requestKey(id), (current) => {
				if (!isMediaRequest(current)) {
					throw new RequestNotFoundError(`Request with ID ${id} not found.`);
				}

				const updatedAt = new Date().toISOString();
				return {
					...current,
					status,
					updatedAt,
					...(notes !== undefined ? { notes: notes === "" ? undefined : notes } : {}),
					...(status === "available" ? { availableAt: updatedAt } : { availableAt: undefined, matchedMetadataId: undefined }),
				};
			});

			if (!isMediaRequest(stored)) {
				throw new RequestNotFoundError(`Request with ID ${id} not found.`);
			}

			return stored;
		});

		this.host.logger.info("Media request status updated", {
			id,
			title: req.title,
			newStatus: status,
		});

		return req;
	}

	async deleteRequest(id: string, requesterUserId?: string, isAdmin = false): Promise<void> {
		const deletedTitle = await this.serialize(async () => {
			await this.ensureMigrated();
			const request = await this.readRequest(id);
			if (!request) {
				throw new RequestNotFoundError(`Request with ID ${id} not found.`);
			}
			// Fail closed: a non-admin caller without an identity cannot prove ownership.
			if (!isAdmin && (!requesterUserId || request.requestedBy.userId !== requesterUserId)) {
				throw new RequestPermissionError("You do not have permission to delete this request.");
			}

			await this.host.storage.delete(this.requestKey(id));
			await this.host.storage.update(INDEX_KEY, (current) => removeIds(current, [id]));

			return request.title;
		});

		this.host.logger.info("Media request deleted", { id, title: deletedTitle });
	}

	async markAsAvailable(request: MediaRequest, metadataId?: string): Promise<void> {
		const fulfilled = await this.serialize(async () => {
			await this.ensureMigrated();
			let outcome: MediaRequest | undefined;
			// The sync read this request earlier; it may have been deleted since. Updating a missing
			// key would hand `undefined` back to the host, which rejects non-serializable results.
			if ((await this.readRequest(request.id)) !== undefined) {
				await this.host.storage.update(this.requestKey(request.id), (current) => {
					if (!isMediaRequest(current) || current.status === "available") return current;

					const availableAt = new Date().toISOString();
					outcome = { ...current, status: "available", availableAt, updatedAt: availableAt, matchedMetadataId: metadataId };

					return outcome;
				});
			}

			return outcome;
		});

		if (!fulfilled) return;

		this.host.logger.info("Media request fulfilled and marked as available", {
			requestId: fulfilled.id,
			title: fulfilled.title,
			...(metadataId ? { metadataId } : {}),
			userId: fulfilled.requestedBy.userId,
		});

		// send the notification
		if (this.config.notifyOnAvailable) {
			try {
				await this.host.notifications.create({
					userId: fulfilled.requestedBy.userId,
					profileId: fulfilled.requestedBy.profileId,
					type: "media.available",
					title: "Your requested title is now available!",
					message: `"${fulfilled.title}" was just added to your ReelVault library.`,
					data: {
						requestId: fulfilled.id,
						...(metadataId ? { metadataId } : {}),
						title: fulfilled.title,
						mediaType: fulfilled.mediaType,
					},
					...(metadataId ? { link: `/metadata/${metadataId}` } : {}),
				});
				this.host.logger.info("Notification sent to user for fulfilled request", {
					userId: fulfilled.requestedBy.userId,
					title: fulfilled.title,
				});
			} catch (err) {
				this.host.logger.error("Failed to send availability notification", err, {
					userId: fulfilled.requestedBy.userId,
					requestId: fulfilled.id,
				});
			}
		}
	}

	async getSummary(userId?: string): Promise<RequestsSummary> {
		const all = await this.getAllRequests();
		const scoped = userId ? all.filter((request) => request.requestedBy.userId === userId) : all;
		return {
			total: scoped.length,
			pending: scoped.filter((r) => r.status === "pending").length,
			approved: scoped.filter((r) => r.status === "approved").length,
			inProgress: scoped.filter((r) => r.status === "in_progress").length,
			available: scoped.filter((r) => r.status === "available").length,
			rejected: scoped.filter((r) => r.status === "rejected").length,
		};
	}

	private async serialize<T>(operation: () => Promise<T>): Promise<T> {
		const previous = this.writeQueue;
		const finished = Promise.withResolvers<void>();
		this.writeQueue = finished.promise;
		try {
			await previous;

			return await operation();
		} finally {
			finished.resolve();
		}
	}

	private requestKey(id: string): string {
		return `${REQUEST_KEY_PREFIX}${id}`;
	}

	private async readRequest(id: string): Promise<MediaRequest | undefined> {
		const entry = await this.readRequestEntry(id);
		// A corrupt entry met on a single read is dropped from the index too, so
		// it cannot squat there against the stored-requests cap forever.
		if (entry.corrupt) await this.removeFromIndex([id]);

		return entry.request;
	}

	/**
	 * `corrupt` marks a value living under the key that fails validation. Such
	 * entries are invisible to readers, so their ids are dropped from the index
	 * when met (see {@link readRequests}); only already-corrupt data reaches this.
	 */
	private async readRequestEntry(id: string): Promise<{ request: MediaRequest | undefined; corrupt: boolean }> {
		const stored = await this.host.storage.get(this.requestKey(id));
		if (isMediaRequest(stored)) return { request: stored, corrupt: false };

		return { request: undefined, corrupt: stored !== undefined };
	}

	private async removeFromIndex(ids: readonly string[]): Promise<void> {
		if (ids.length === 0) return;
		await this.host.storage.update(INDEX_KEY, (current) => removeIds(current, ids));
	}

	private async readRequests(ids: readonly string[]): Promise<MediaRequest[]> {
		const requests: MediaRequest[] = [];
		// Ids from the index whose entry is corrupt or gone: dropped from the
		// index below, in one update, so they stop counting against the cap.
		const staleIds: string[] = [];
		for (let start = 0; start < ids.length; start += READ_BATCH_SIZE) {
			const batch = await Promise.all(
				ids.slice(start, start + READ_BATCH_SIZE).map(async (id) => ({ id, entry: await this.readRequestEntry(id) })),
			);
			for (const { id, entry } of batch) {
				if (entry.request) requests.push(entry.request);
				else staleIds.push(id);
			}
		}
		await this.removeFromIndex(staleIds);

		return requests;
	}

	private async readIndex(): Promise<string[]> {
		await this.ensureMigrated();
		const stored = await this.host.storage.get(INDEX_KEY);
		if (isStringArray(stored) && stored.length > 0) return stored;

		// A corrupt (or wiped) index must not orphan the requests behind their
		// per-request keys: rebuild the id list from the keys that are actually
		// stored, and persist it so later reads take the fast path again. The
		// sweep in readRequests drops ids whose entries no longer validate.
		const keys = await this.host.storage.list(REQUEST_KEY_PREFIX);
		const ids = keys
			.filter((key) => key.startsWith(REQUEST_KEY_PREFIX))
			.map((key) => key.slice(REQUEST_KEY_PREFIX.length))
			.filter((id) => id !== "" && this.requestKey(id).length <= 128);
		const capped = await this.capRebuiltIds(ids);
		if (capped.length === 0) return [];

		try {
			// Merge, never replace: a concurrent create may have appended its id
			// between the read above and this write. The merge keeps current ids
			// first, so the concurrent request wins the cap over rebuilt ones.
			const merged = await this.host.storage.update(INDEX_KEY, (current) => mergeIds(current, capped).slice(0, MAX_STORED_REQUESTS));
			if (isStringArray(merged)) return merged;
		} catch (error) {
			this.host.logger.warn("Failed to persist the rebuilt media request index", {
				error: error instanceof Error ? error.message : String(error),
			});
		}

		return capped;
	}

	/**
	 * The rebuilt ids capped to the index budget. More stored keys than the cap can
	 * only exist after a corrupt/wiped index; the newest requests by createdAt are
	 * kept (id breaks ties) so the survivors are deterministic instead of depending
	 * on the host's key order. Unreadable entries are dropped here; readRequests
	 * also sweeps them out of the index.
	 */
	private async capRebuiltIds(ids: readonly string[]): Promise<string[]> {
		if (ids.length <= MAX_STORED_REQUESTS) return [...ids];

		const entries: Array<{ id: string; createdAt: string }> = [];
		for (let start = 0; start < ids.length; start += READ_BATCH_SIZE) {
			const batch = await Promise.all(
				ids.slice(start, start + READ_BATCH_SIZE).map(async (id) => ({ id, entry: await this.readRequestEntry(id) })),
			);
			for (const { id, entry } of batch) {
				if (entry.request) entries.push({ id, createdAt: entry.request.createdAt });
			}
		}

		return entries
			.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
			.slice(0, MAX_STORED_REQUESTS)
			.map((entry) => entry.id);
	}

	/** Moves requests kept by earlier versions into per-request keys once. Every caller shares that run, so no write can interleave with it. */
	private ensureMigrated(): Promise<void> {
		this.migration ??= this.migrateLegacyList();

		return this.migration;
	}

	/** Each step can run again, so an interrupted move is safe. A failed run is retried by the next caller. */
	private async migrateLegacyList(): Promise<void> {
		try {
			const legacy = await this.host.storage.get(LEGACY_LIST_KEY);
			if (legacy === undefined) return;
			if (!Array.isArray(legacy)) {
				this.host.logger.warn("Keeping invalid legacy media request storage", { key: LEGACY_LIST_KEY });
				return;
			}

			// One malformed entry must not hide the valid ones: move what validates, then rewrite the
			// legacy value to hold only the malformed entries. Keeping the migrated snapshot in it would
			// replay it on every restart, reverting newer writes and resurrecting deleted requests.
			const valid: MediaRequest[] = [];
			const malformed: unknown[] = [];
			for (const item of legacy) {
				if (isMediaRequest(item)) valid.push(item);
				else malformed.push(item);
			}

			for (const request of valid) await this.host.storage.set(this.requestKey(request.id), request);
			if (valid.length > 0) {
				const legacyIds = valid.map((request) => request.id);
				await this.host.storage.update(INDEX_KEY, (current) => mergeIds(current, legacyIds));
			}
			if (malformed.length > 0) {
				// A value holding only malformed entries was already shrunk (and reported) by an earlier
				// run: leave it untouched and stay silent instead of rewriting and warning on every restart.
				if (valid.length > 0) {
					this.host.logger.warn(
						"Skipped malformed legacy media requests during migration; keeping only the malformed entries in the legacy value",
						{ malformedCount: malformed.length },
					);
					await this.host.storage.set(LEGACY_LIST_KEY, malformed);
				}
				return;
			}
			await this.host.storage.delete(LEGACY_LIST_KEY);
		} catch (error) {
			this.migration = undefined;
			throw error;
		}
	}
}

const REQUEST_STATUSES: ReadonlySet<string> = new Set(["pending", "approved", "in_progress", "available", "rejected"]);
const REQUEST_MEDIA_TYPES: ReadonlySet<string> = new Set(["movie", "tv_show"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOptionalString(value: unknown): boolean {
	return value === undefined || typeof value === "string";
}

/**
 * Deep enough for every field the manager dereferences (`requestedBy.userId`, the
 * dedupe/summary/status fields, the timestamps): a shallow `{id}` entry must be
 * dropped as malformed instead of crashing the user-scoped list.
 */
function isMediaRequest(value: unknown): value is MediaRequest {
	if (!isRecord(value)) return false;
	if (!(typeof value.id === "string" && value.id !== "")) return false;
	if (typeof value.title !== "string") return false;
	if (typeof value.mediaType !== "string" || !REQUEST_MEDIA_TYPES.has(value.mediaType)) return false;
	if (typeof value.status !== "string" || !REQUEST_STATUSES.has(value.status)) return false;
	if (typeof value.createdAt !== "string" || typeof value.updatedAt !== "string") return false;
	if (!isRecord(value.requestedBy) || typeof value.requestedBy.userId !== "string" || value.requestedBy.userId === "") return false;
	if (!(isOptionalString(value.requestedBy.profileId) && isOptionalString(value.requestedBy.userName))) return false;
	if (value.year !== undefined && (typeof value.year !== "number" || !Number.isFinite(value.year))) return false;
	for (const key of [
		"tmdbId",
		"imdbId",
		"providerId",
		"externalId",
		"posterPath",
		"overview",
		"notes",
		"availableAt",
		"matchedMetadataId",
	] as const) {
		if (!isOptionalString(value[key])) return false;
	}

	return true;
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function appendId(current: unknown, id: string): string[] {
	const ids = isStringArray(current) ? current : [];

	return ids.includes(id) ? ids : [...ids, id];
}

function mergeIds(current: unknown, added: readonly string[]): string[] {
	return [...new Set([...(isStringArray(current) ? current : []), ...added])];
}

function removeIds(current: unknown, removed: readonly string[]): string[] {
	const drop = new Set(removed);

	return (isStringArray(current) ? current : []).filter((id) => !drop.has(id));
}
