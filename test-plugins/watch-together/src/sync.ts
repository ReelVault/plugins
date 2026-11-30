/** Playback fields shared by the backend room state and the room wire contract. */
export interface PlaybackSyncState {
	readonly position: number;
	readonly playing: boolean;
	readonly rate: number;
	/** ISO timestamp of the moment `position` was true. */
	readonly updatedAt: string;
}

/** Non-negative, finite position with an optional duration ceiling. */
export function clampPosition(position: number, durationSeconds?: number): number {
	if (!Number.isFinite(position) || position < 0) return 0;
	if (durationSeconds !== undefined && Number.isFinite(durationSeconds) && durationSeconds >= 0) return Math.min(position, durationSeconds);

	return position;
}

/**
 * Where a client should be *now* when it receives a state snapshot. A late
 * joiner uses the same formula: the snapshot's position is anchored at
 * `updatedAt`, and playback advances from that instant.
 */
export function computeTargetPosition(state: PlaybackSyncState, nowMs: number): number {
	const anchored = clampPosition(state.position);
	if (!(state.playing && Number.isFinite(nowMs))) return anchored;

	const updatedAtMs = Date.parse(state.updatedAt);
	if (!Number.isFinite(updatedAtMs)) return anchored;

	const elapsedSeconds = Math.max(0, (nowMs - updatedAtMs) / 1000);
	const rate = Number.isFinite(state.rate) && state.rate > 0 ? state.rate : 1;

	return clampPosition(anchored + elapsedSeconds * rate);
}

/** True when a client is far enough from the target that a seek is warranted. */
export function shouldSeek(current: number, target: number, tolerance: number): boolean {
	if (!(Number.isFinite(current) && Number.isFinite(target))) return true;
	const bound = Number.isFinite(tolerance) && tolerance >= 0 ? tolerance : 0;

	return Math.abs(current - target) > bound;
}
