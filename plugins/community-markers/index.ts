import { PLUGIN_STORAGE_KEY_PATTERN } from "@reelvault/sdk/common";
import { definePlugin, t } from "@reelvault/sdk/plugin";

import { config } from "./config";
import { deleteRefusal, isVisibleTo, statusAfterVote, type VoteRules } from "./src/moderation";
import {
	DEFAULT_ADMIN_PAGE_SIZE,
	isSegmentStatus,
	isSegmentType,
	MAX_ADMIN_PAGE_SIZE,
	MAX_LABEL_LENGTH,
	MAX_MEDIA_FILE_ID_LENGTH,
	MAX_VOTES_PER_SEGMENT,
	SegmentStore,
} from "./src/segment-store";
import type { CreateSegmentRequest, SegmentSubmission, SegmentType, UpdateSegmentRequest, VoteSegmentRequest } from "./types";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidMediaFileId(value: string): boolean {
	return value.length <= MAX_MEDIA_FILE_ID_LENGTH && PLUGIN_STORAGE_KEY_PATTERN.test(value);
}

type ParseResult<T> = { ok: true; data: T } | { ok: false; code: "segment.invalid" | "segment.label_too_long" };

function parseCreateSegmentRequest(body: unknown): ParseResult<CreateSegmentRequest> {
	if (!isRecord(body)) return { ok: false, code: "segment.invalid" };
	const { mediaFileId, type, startSeconds, endSeconds, label } = body;
	if (typeof mediaFileId !== "string" || mediaFileId.length === 0 || !isSegmentType(type)) {
		return { ok: false, code: "segment.invalid" };
	}
	if (
		typeof startSeconds !== "number" ||
		!Number.isFinite(startSeconds) ||
		typeof endSeconds !== "number" ||
		!Number.isFinite(endSeconds)
	) {
		return { ok: false, code: "segment.invalid" };
	}
	if (label !== undefined && typeof label !== "string") return { ok: false, code: "segment.invalid" };
	const trimmedLabel = typeof label === "string" ? label.trim() : "";
	if (trimmedLabel.length > MAX_LABEL_LENGTH) return { ok: false, code: "segment.label_too_long" };

	return {
		ok: true,
		data: {
			mediaFileId,
			type,
			startSeconds,
			endSeconds,
			...(trimmedLabel ? { label: trimmedLabel } : {}),
		},
	};
}

function parseVoteSegmentRequest(body: unknown): VoteSegmentRequest | null {
	if (!isRecord(body)) return null;
	const value = body.value;
	if (value !== 1 && value !== -1 && value !== 0) return null;
	return { value };
}

function parseUpdateSegmentRequest(body: unknown): ParseResult<UpdateSegmentRequest> {
	if (!isRecord(body)) return { ok: false, code: "segment.invalid" };

	const update: UpdateSegmentRequest = {};
	if (body.type !== undefined) {
		if (!isSegmentType(body.type)) return { ok: false, code: "segment.invalid" };
		update.type = body.type;
	}
	if (body.startSeconds !== undefined) {
		if (typeof body.startSeconds !== "number" || !Number.isFinite(body.startSeconds)) {
			return { ok: false, code: "segment.invalid" };
		}
		update.startSeconds = body.startSeconds;
	}
	if (body.endSeconds !== undefined) {
		if (typeof body.endSeconds !== "number" || !Number.isFinite(body.endSeconds)) {
			return { ok: false, code: "segment.invalid" };
		}
		update.endSeconds = body.endSeconds;
	}
	if (body.label !== undefined) {
		if (typeof body.label !== "string") return { ok: false, code: "segment.invalid" };
		const trimmedLabel = body.label.trim();
		if (trimmedLabel.length > MAX_LABEL_LENGTH) return { ok: false, code: "segment.label_too_long" };
		update.label = trimmedLabel;
	}
	if (body.status !== undefined) {
		if (!isSegmentStatus(body.status)) return { ok: false, code: "segment.invalid" };
		update.status = body.status;
	}
	return { ok: true, data: update };
}

function roundToCentiseconds(value: number): number {
	return Math.round(value * 100) / 100;
}

function maxDurationSeconds(durationMs: number | undefined): number | undefined {
	if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs <= 0) return undefined;
	return durationMs / 1000;
}

type TimeResult = { ok: true; startSeconds: number; endSeconds: number } | { ok: false; code: "segment.invalid" | "segment.range_invalid" };

function normalizeSegmentTimes(type: SegmentType, startSeconds: number, endSeconds: number, durationMs: number | undefined): TimeResult {
	if (!(Number.isFinite(startSeconds) && Number.isFinite(endSeconds))) return { ok: false, code: "segment.invalid" };
	const start = roundToCentiseconds(startSeconds);
	const end = type === "highlight" ? start : roundToCentiseconds(endSeconds);
	if (start < 0) return { ok: false, code: "segment.range_invalid" };
	const durationSeconds = maxDurationSeconds(durationMs);
	if (type === "highlight") {
		if (durationSeconds !== undefined && start > durationSeconds) return { ok: false, code: "segment.range_invalid" };
		return { ok: true, startSeconds: start, endSeconds: start };
	}
	if (end <= start) return { ok: false, code: "segment.range_invalid" };
	if (durationSeconds !== undefined && end > durationSeconds) return { ok: false, code: "segment.range_invalid" };
	return { ok: true, startSeconds: start, endSeconds: end };
}

function parsePaginationValue(raw: string | undefined, fallback: number, min: number, max: number): number {
	if (raw === undefined || raw.trim() === "") return fallback;
	const value = Number(raw);
	if (!Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, Math.trunc(value)));
}

function userVoteValue(segment: SegmentSubmission, userId: string): 1 | -1 | 0 {
	if (segment.upvotes.includes(userId)) return 1;
	if (segment.downvotes.includes(userId)) return -1;
	return 0;
}

function toPublicSegment(segment: SegmentSubmission, user: { id: string }) {
	// Projection: no submitter identities and no voter lists — only what the
	// UI renders (score, own vote, own-submission flag).
	return {
		id: segment.id,
		mediaFileId: segment.mediaFileId,
		type: segment.type,
		startSeconds: segment.startSeconds,
		endSeconds: segment.endSeconds,
		label: segment.label,
		createdAt: segment.createdAt,
		updatedAt: segment.updatedAt,
		score: segment.score,
		status: segment.status,
		isMine: segment.submittedByUserId === user.id,
		userVote: userVoteValue(segment, user.id),
	};
}

const MAX_SEGMENT_ID_CHARS = 128;
const SegmentTypeSchema = t.Union([
	t.Literal("intro"),
	t.Literal("credits"),
	t.Literal("recap"),
	t.Literal("chapter"),
	t.Literal("highlight"),
]);
const SegmentStatusSchema = t.Union([t.Literal("pending"), t.Literal("approved"), t.Literal("rejected"), t.Literal("hidden")]);
const MediaFileIdSchema = t.String({ maxLength: MAX_MEDIA_FILE_ID_LENGTH, pattern: PLUGIN_STORAGE_KEY_PATTERN.source });
const SegmentIdSchema = t.String({ maxLength: MAX_SEGMENT_ID_CHARS, pattern: PLUGIN_STORAGE_KEY_PATTERN.source });
const SegmentLabelSchema = t.String({ maxLength: MAX_LABEL_LENGTH });
const MediaFileQuerySchema = t.Object({ mediaFileId: MediaFileIdSchema });
const SegmentQuerySchema = t.Object({ id: SegmentIdSchema, mediaFileId: MediaFileIdSchema });
const AdminSegmentsQuerySchema = t.Object({
	limit: t.Optional(t.String({ maxLength: 8, pattern: "^[0-9]+$" })),
	offset: t.Optional(t.String({ maxLength: 16, pattern: "^[0-9]+$" })),
});
const CreateSegmentBodySchema = t.Object({
	mediaFileId: MediaFileIdSchema,
	type: SegmentTypeSchema,
	startSeconds: t.Number(),
	endSeconds: t.Number(),
	label: t.Optional(SegmentLabelSchema),
});
const VoteSegmentBodySchema = t.Object({ value: t.Union([t.Literal(1), t.Literal(-1), t.Literal(0)]) });
const UpdateSegmentBodySchema = t.Object({
	type: t.Optional(SegmentTypeSchema),
	startSeconds: t.Optional(t.Number()),
	endSeconds: t.Optional(t.Number()),
	label: t.Optional(SegmentLabelSchema),
	status: t.Optional(SegmentStatusSchema),
});

export default definePlugin(config, {
	async setup(host) {
		const { approvalThreshold, rejectionThreshold, autoApprove, downvotesToHide } = host.config;
		const rules: VoteRules = { approvalThreshold, rejectionThreshold, autoApprove, downvotesToHide };
		const store = new SegmentStore(host);

		host.logger.info("Community Markers plugin initialized", {
			approvalThreshold,
			rejectionThreshold,
			downvotesToHide,
			autoApprove,
		});

		// Helper to sync approved segments into ReelVault's native media_markers table.
		// It reads the segments back from storage, so callers must store their changes first.
		async function syncApprovedMarkers(mediaFileId: string): Promise<void> {
			try {
				const segments = await store.loadSegments(mediaFileId);
				const approved = segments.filter((s) => s.status === "approved");

				const markersToSet = approved.map((s) => ({
					type: s.type,
					startSeconds: s.startSeconds,
					endSeconds: s.endSeconds,
					label: s.label ?? s.type.toUpperCase(),
					source: "plugin" as const,
					pluginId: "org.reelvault.community-markers",
				}));

				await host.markers.set(mediaFileId, markersToSet);
				host.logger.debug("Synchronized approved community markers to core", {
					mediaFileId,
					count: markersToSet.length,
				});
			} catch (err) {
				host.logger.error("Failed to sync approved markers to core", err, { mediaFileId });
			}
		}

		// GET /segments?mediaFileId=...
		await host.routes.register({
			method: "GET",
			path: "/segments",
			access: "user",
			query: MediaFileQuerySchema,
			handler: async ({ query, user }) => {
				const mediaFileId = query.mediaFileId;
				if (!mediaFileId) {
					return { status: 400, body: { code: "segment.media_required" } };
				}
				if (!isValidMediaFileId(mediaFileId)) {
					return { status: 400, body: { code: "segment.invalid" } };
				}

				const result = await store.withMediaFileLock(mediaFileId, async () => {
					const segments = await store.loadSegments(mediaFileId);
					// Projection without submitter/voter identities (info-leak). Hidden segments stay out of the list.
					return segments.filter((s) => isVisibleTo(s, user)).map((s) => toPublicSegment(s, user));
				});

				return { body: result };
			},
		});

		// POST /segments - submit a new segment
		await host.routes.register({
			method: "POST",
			path: "/segments",
			access: "user",
			body: CreateSegmentBodySchema,
			handler: async ({ body, user }) => {
				const parsed = parseCreateSegmentRequest(body);
				if (!parsed.ok) {
					return { status: 400, body: { code: parsed.code } };
				}
				const data = parsed.data;

				// Only submit for files that actually exist in the library.
				const mediaFile = await host.media.get(data.mediaFileId);
				if (!mediaFile) {
					return { status: 404, body: { code: "segment.media_not_found" } };
				}

				const times = normalizeSegmentTimes(data.type, data.startSeconds, data.endSeconds, mediaFile.durationMs);
				if (!times.ok) {
					return { status: 400, body: { code: times.code } };
				}

				try {
					const outcome = await store.withMediaFileLock(data.mediaFileId, async () => {
						const now = new Date().toISOString();
						const newSubmission: SegmentSubmission = {
							id: crypto.randomUUID(),
							mediaFileId: data.mediaFileId,
							type: data.type,
							startSeconds: times.startSeconds,
							endSeconds: times.endSeconds,
							...(data.label === undefined ? {} : { label: data.label }),
							submittedByUserId: user.id,
							submittedByProfileId: user.profileId,
							createdAt: now,
							updatedAt: now,
							upvotes: [],
							downvotes: [],
							score: 0,
							status: autoApprove ? "approved" : "pending",
						};
						const created = await store.create(newSubmission);
						if (created !== "ok") return null;
						return newSubmission;
					});

					if (!outcome) {
						return { status: 409, body: { code: "segment.limit_reached" } };
					}

					if (outcome.status === "approved") {
						await syncApprovedMarkers(data.mediaFileId);
						host.realtime.broadcast("segment:approved", toPublicSegment(outcome, user));
					} else {
						host.realtime.broadcast("segment:submitted", toPublicSegment(outcome, user));
					}

					host.logger.info("New community segment submitted", {
						id: outcome.id,
						mediaFileId: data.mediaFileId,
						type: data.type,
						userId: user.id,
						status: outcome.status,
					});

					return {
						status: 201,
						body: toPublicSegment(outcome, user),
					};
				} catch (err) {
					// Storage overflow (64 KiB per key) and similar failures must not 500 raw.
					host.logger.error("Failed to store community segment", err, { mediaFileId: data.mediaFileId });
					return { status: 507, body: { code: "segment.storage_full" } };
				}
			},
		});

		// POST /segments/vote - vote on a segment (+1, -1, 0)
		await host.routes.register({
			method: "POST",
			path: "/segments/vote",
			access: "user",
			query: SegmentQuerySchema,
			body: VoteSegmentBodySchema,
			handler: async ({ query, body, user }) => {
				const segmentId = query.id;
				const mediaFileId = query.mediaFileId;
				const voteData = parseVoteSegmentRequest(body);

				if (!(segmentId && mediaFileId && voteData)) {
					return { status: 400, body: { code: "segment.vote_params_required" } };
				}
				if (!isValidMediaFileId(mediaFileId)) {
					return { status: 400, body: { code: "segment.invalid" } };
				}

				const voted = await store.withMediaFileLock(mediaFileId, async () => {
					const segments = await store.loadSegments(mediaFileId);
					const segment = segments.find((s) => s.id === segmentId);

					if (!segment) return { kind: "not_found" } as const;
					if (segment.submittedByUserId === user.id) return { kind: "self_vote" } as const;

					const previousVote = userVoteValue(segment, user.id);
					if (previousVote === voteData.value) {
						return { kind: "unchanged", segment } as const;
					}

					const voters = new Set([...segment.upvotes, ...segment.downvotes]);
					if (!voters.has(user.id) && voters.size >= MAX_VOTES_PER_SEGMENT) {
						return { kind: "limit_reached" } as const;
					}

					// Update the vote list
					segment.upvotes = segment.upvotes.filter((uid) => uid !== user.id);
					segment.downvotes = segment.downvotes.filter((uid) => uid !== user.id);

					if (voteData.value === 1) {
						segment.upvotes.push(user.id);
					} else if (voteData.value === -1) {
						segment.downvotes.push(user.id);
					}

					segment.score = segment.upvotes.length - segment.downvotes.length;
					segment.updatedAt = new Date().toISOString();

					const previousStatus = segment.status;
					segment.status = statusAfterVote(segment, rules);

					// Store first: the marker sync reads the segments back from storage.
					await store.saveSegment(segment);
					if (segment.status !== previousStatus) {
						await syncApprovedMarkers(mediaFileId);
					}

					return { kind: "voted", segment, previousStatus } as const;
				});

				if (voted.kind === "not_found") {
					return { status: 404, body: { code: "segment.not_found" } };
				}
				if (voted.kind === "self_vote") {
					return { status: 403, body: { code: "segment.self_vote" } };
				}
				if (voted.kind === "limit_reached") {
					return { status: 409, body: { code: "segment.limit_reached" } };
				}
				if (voted.kind === "unchanged") {
					return { body: toPublicSegment(voted.segment, user) };
				}

				const { segment: updatedSegment, previousStatus } = voted;
				if (updatedSegment.status !== previousStatus) {
					if (updatedSegment.status === "hidden") {
						// Hidden segments are announced without their content: only identifiers and status.
						host.realtime.broadcast("segment:hidden", {
							id: updatedSegment.id,
							mediaFileId,
							score: updatedSegment.score,
							status: updatedSegment.status,
						});
					} else if (updatedSegment.status === "rejected") {
						host.realtime.broadcast("segment:rejected", toPublicSegment(updatedSegment, user));
					} else if (updatedSegment.status === "approved") {
						host.realtime.broadcast("segment:approved", toPublicSegment(updatedSegment, user));
					}
				}

				host.realtime.broadcast("segment:voted", {
					id: updatedSegment.id,
					mediaFileId,
					score: updatedSegment.score,
					status: updatedSegment.status,
				});

				return {
					body: toPublicSegment(updatedSegment, user),
				};
			},
		});

		// DELETE /segments - delete a submission (author)
		await host.routes.register({
			method: "DELETE",
			path: "/segments",
			access: "user",
			query: SegmentQuerySchema,
			handler: async ({ query, user }) => {
				const segmentId = query.id;
				const mediaFileId = query.mediaFileId;

				if (!(segmentId && mediaFileId)) {
					return { status: 400, body: { code: "segment.params_required" } };
				}
				if (!isValidMediaFileId(mediaFileId)) {
					return { status: 400, body: { code: "segment.invalid" } };
				}

				const wasApproved = await store.withMediaFileLock(mediaFileId, async () => {
					const segments = await store.loadSegments(mediaFileId);
					const segment = segments.find((s) => s.id === segmentId);
					if (!segment) return null;

					const refusal = deleteRefusal(segment, user);
					if (refusal) return refusal;

					const approved = segment.status === "approved";
					await store.removeSegment(segment);
					return approved;
				});

				if (wasApproved === null) {
					return { status: 404, body: { code: "segment.not_found" } };
				}
				if (wasApproved === "forbidden") {
					return { status: 403, body: { code: "segment.forbidden" } };
				}
				if (wasApproved === "locked") {
					return { status: 409, body: { code: "segment.locked" } };
				}

				if (wasApproved) {
					await syncApprovedMarkers(mediaFileId);
				}

				host.realtime.broadcast("segment:deleted", { id: segmentId, mediaFileId });

				return { body: { success: true } };
			},
		});

		// ----------------------------------------------------
		// ADMIN ROUTES (access: "admin")
		// ----------------------------------------------------

		// GET /admin/segments - paginated segments across every file, newest first
		await host.routes.register({
			method: "GET",
			path: "/admin/segments",
			access: "admin",
			query: AdminSegmentsQuerySchema,
			handler: async ({ query }) => {
				const limit = parsePaginationValue(query.limit, DEFAULT_ADMIN_PAGE_SIZE, 1, MAX_ADMIN_PAGE_SIZE);
				const offset = parsePaginationValue(query.offset, 0, 0, Number.MAX_SAFE_INTEGER);
				const page = await store.adminPage(limit, offset);

				return {
					body: {
						segments: page.segments,
						total: page.total,
						limit,
						offset,
						hasMore: page.hasMore,
					},
				};
			},
		});

		// PATCH /admin/segments - edit/approve a segment (admin)
		await host.routes.register({
			method: "PATCH",
			path: "/admin/segments",
			access: "admin",
			query: SegmentQuerySchema,
			body: UpdateSegmentBodySchema,
			handler: async ({ query, body }) => {
				const segmentId = query.id;
				const mediaFileId = query.mediaFileId;
				const parsed = parseUpdateSegmentRequest(body);

				if (!(segmentId && mediaFileId)) {
					return { status: 400, body: { code: "segment.params_required" } };
				}
				if (!isValidMediaFileId(mediaFileId)) {
					return { status: 400, body: { code: "segment.invalid" } };
				}
				if (!parsed.ok) {
					return { status: 400, body: { code: parsed.code } };
				}
				const updateData = parsed.data;

				const mediaFile = await host.media.get(mediaFileId);
				const durationMs = mediaFile?.durationMs;

				return await store.withMediaFileLock(mediaFileId, async () => {
					const segments = await store.loadSegments(mediaFileId);
					const segment = segments.find((s) => s.id === segmentId);

					if (!segment) {
						return { status: 404, body: { code: "segment.not_found" } };
					}

					const nextType = updateData.type ?? segment.type;
					const times = normalizeSegmentTimes(
						nextType,
						updateData.startSeconds ?? segment.startSeconds,
						updateData.endSeconds ?? segment.endSeconds,
						durationMs,
					);
					if (!times.ok) {
						return { status: 400, body: { code: times.code } };
					}

					segment.type = nextType;
					segment.startSeconds = times.startSeconds;
					segment.endSeconds = times.endSeconds;

					if (updateData.label !== undefined) {
						segment.label = updateData.label || undefined;
					}

					if (updateData.status) {
						segment.status = updateData.status;
					}

					// Any administrator edit is a decision: community votes no longer change this segment.
					segment.lockedByAdmin = true;
					segment.updatedAt = new Date().toISOString();
					await store.saveSegment(segment);
					await syncApprovedMarkers(mediaFileId);

					// Realtime carries identifiers and status only; the full record stays in the admin response.
					host.realtime.broadcast("segment:updated", {
						id: segment.id,
						mediaFileId,
						score: segment.score,
						status: segment.status,
					});

					return { body: segment };
				});
			},
		});

		// DELETE /admin/segments - delete a segment (admin)
		await host.routes.register({
			method: "DELETE",
			path: "/admin/segments",
			access: "admin",
			query: SegmentQuerySchema,
			handler: async ({ query }) => {
				const segmentId = query.id;
				const mediaFileId = query.mediaFileId;

				if (!(segmentId && mediaFileId)) {
					return { status: 400, body: { code: "segment.params_required" } };
				}
				if (!isValidMediaFileId(mediaFileId)) {
					return { status: 400, body: { code: "segment.invalid" } };
				}

				return await store.withMediaFileLock(mediaFileId, async () => {
					const segments = await store.loadSegments(mediaFileId);
					const segment = segments.find((s) => s.id === segmentId);

					if (!segment) {
						return { status: 404, body: { code: "segment.not_found" } };
					}

					const wasApproved = segment.status === "approved";
					await store.removeSegment(segment);

					if (wasApproved) {
						await syncApprovedMarkers(mediaFileId);
					}

					host.realtime.broadcast("segment:deleted", { id: segmentId, mediaFileId });

					return { body: { success: true } };
				});
			},
		});
	},
});
