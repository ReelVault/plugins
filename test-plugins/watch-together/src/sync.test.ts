import { describe, expect, test } from "bun:test";

import { clampPosition, computeTargetPosition, type PlaybackSyncState, shouldSeek } from "./sync";

const at = (iso: string, overrides: Partial<PlaybackSyncState> = {}): PlaybackSyncState => ({
	position: 100,
	playing: true,
	rate: 1,
	updatedAt: iso,
	...overrides,
});

describe("watch-together sync helpers", () => {
	test("paused state stays at its anchored position", () => {
		const state = at("2026-01-01T00:00:00.000Z", { playing: false });
		expect(computeTargetPosition(state, Date.parse("2026-01-01T00:05:00.000Z"))).toBe(100);
	});

	test("playing state advances by elapsed wall time at the given rate", () => {
		const updatedAtMs = Date.parse("2026-01-01T00:00:00.000Z");
		expect(computeTargetPosition(at("2026-01-01T00:00:00.000Z"), updatedAtMs + 5000)).toBe(105);
		expect(computeTargetPosition(at("2026-01-01T00:00:00.000Z", { rate: 2 }), updatedAtMs + 5000)).toBe(110);
		expect(computeTargetPosition(at("2026-01-01T00:00:00.000Z", { rate: 0.5 }), updatedAtMs + 4000)).toBe(102);
	});

	test("late joiner catches up from a stale snapshot", () => {
		const state = at("2026-01-01T00:10:00.000Z", { position: 30, rate: 1.5 });
		const nowMs = Date.parse("2026-01-01T00:10:12.000Z");
		expect(computeTargetPosition(state, nowMs)).toBe(48);
	});

	test("future timestamps and invalid rates do not move the playhead backwards", () => {
		const state = at("2026-01-01T00:00:10.000Z", { position: 12 });
		expect(computeTargetPosition(state, Date.parse("2026-01-01T00:00:00.000Z"))).toBe(12);
		expect(computeTargetPosition(at("not-a-date", { rate: 4 }), 1000)).toBe(100);
	});

	test("shouldSeek respects the tolerance boundary", () => {
		expect(shouldSeek(100, 100.5, 0.5)).toBe(false);
		expect(shouldSeek(100, 100.51, 0.5)).toBe(true);
		expect(shouldSeek(Number.NaN, 100, 0.5)).toBe(true);
		expect(shouldSeek(100, 100.2, -1)).toBe(true);
	});

	test("clampPosition bounds negatives, NaN and optional duration", () => {
		expect(clampPosition(-4)).toBe(0);
		expect(clampPosition(Number.NaN)).toBe(0);
		expect(clampPosition(42, 30)).toBe(30);
		expect(clampPosition(12, 30)).toBe(12);
	});
});
