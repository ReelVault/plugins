/**
 * Pure helpers for cache keys and staleness. Storage keys only allow letters,
 * digits, dot, underscore and dash, so the logical key
 * `fingerprint:<mediaFileId>:<revision>` is encoded into a stable, safe key.
 */

export const CACHE_PREFIX = "intro-detect.fingerprint.";
export const STATUS_KEY = "intro-detect.status";

export interface RevisionSnapshot {
	size: number | null;
	sourceMtimeMs: number | null;
	audioStreams: ReadonlyArray<{ index: number; channels: number | null; isDefault: boolean }>;
}

function hash32(input: string): string {
	let hash = 2166136261;
	for (let index = 0; index < input.length; index += 1) {
		hash ^= input.charCodeAt(index);
		hash = Math.imul(hash, 16777619);
	}
	return (hash >>> 0).toString(16).padStart(8, "0");
}

/** Short deterministic digest of the host's source-revision snapshot. */
export function revisionFingerprint(revision: RevisionSnapshot | null): string {
	if (revision === null) return "unknown";
	const streams = revision.audioStreams.map((stream) => `${stream.index}:${stream.channels ?? "-"}:${stream.isDefault ? 1 : 0}`).join(",");
	const canonical = `${revision.size ?? "-"}|${revision.sourceMtimeMs ?? "-"}|${streams}`;
	return hash32(canonical);
}

/** Stable storage key; the media file id and revision are hashed, never exposed. */
export function cacheKeyFor(mediaFileId: string, revisionKey: string): string {
	const idHash = `${hash32(mediaFileId)}.${hash32(`id:${mediaFileId}`)}`;
	return `${CACHE_PREFIX}${idHash}.${revisionKey.slice(0, 16)}`;
}

export function dedupeKeyFor(mediaFileId: string): string {
	return `intro-detect.analyze.${mediaFileId}`;
}

export function isStaleFingerprint(
	record: { readonly mediaFileId: string; readonly revisionKey: string },
	liveMediaFileIds: ReadonlySet<string>,
	currentRevisionKey: string,
): boolean {
	if (!liveMediaFileIds.has(record.mediaFileId)) return true;
	return record.revisionKey !== currentRevisionKey;
}
