import { describe, expect, test } from "bun:test";

import {
	dequantizeEnvelope,
	detectCredits,
	type DetectionOptions,
	detectSegments,
	envelopeSimilarity,
	normalizeEnvelope,
	pcmToEnergyWindows,
	quantizeEnvelope,
} from "./detect";
import { creditsEnvelope, envelopeToPcm, episodeEnvelope } from "./test-signals";

const OPTIONS: DetectionOptions = {
	windowSeconds: 0.5,
	maxIntroSeconds: 180,
	maxCreditsSeconds: 300,
};

describe("detect.ts (pure signal analysis)", () => {
	test("synthetic PCM decodes to the expected RMS windows", () => {
		const envelope = [0.1, 0.5, 0.9];
		const windows = pcmToEnergyWindows(envelopeToPcm(envelope), 0.5);

		expect(windows).toHaveLength(3);
		for (const [index, expected] of envelope.entries()) {
			expect(Math.abs((windows[index] ?? 0) - expected)).toBeLessThan(0.01);
		}
	});

	test("a recurring intro is found across sibling episodes", () => {
		const current = normalizeEnvelope(episodeEnvelope(120, 12, 1));
		const siblings = [2, 3].map((seed) => ({
			mediaFileId: `sibling-${seed}`,
			envelope: normalizeEnvelope(episodeEnvelope(120, 12, seed)),
		}));

		const result = detectSegments(current, siblings, OPTIONS);
		expect(result.intro).not.toBeNull();
		expect(result.intro?.startSeconds).toBe(0);
		expect(result.intro?.endSeconds).toBe(6);
		expect(result.intro?.confidence ?? 0).toBeGreaterThan(0.6);
		expect(result.credits).toBeNull();
	});

	test("credits are found from a low fading tail", () => {
		const envelope = normalizeEnvelope(creditsEnvelope(120, 80));
		const credits = detectCredits(envelope, OPTIONS);

		expect(credits).not.toBeNull();
		expect(credits?.startSeconds ?? 0).toBeGreaterThanOrEqual(39);
		expect(credits?.startSeconds ?? 0).toBeLessThanOrEqual(41);
		expect(credits?.endSeconds).toBe(60);
		expect(credits?.confidence ?? 0).toBeGreaterThan(0.6);
	});

	test("varying episodes produce no false intro or credits marker", () => {
		const current = normalizeEnvelope(episodeEnvelope(120, 0, 1));
		const siblings = [2, 3].map((seed) => ({
			mediaFileId: `sibling-${seed}`,
			envelope: normalizeEnvelope(episodeEnvelope(120, 0, seed)),
		}));

		expect(detectSegments(current, siblings, OPTIONS)).toEqual({ intro: null, credits: null });
	});

	test("no sibling data means no intro marker", () => {
		const current = normalizeEnvelope(episodeEnvelope(120, 12, 1));

		expect(detectSegments(current, [], OPTIONS).intro).toBeNull();
	});

	test("similarity, quantization and dequantization are deterministic", () => {
		expect(envelopeSimilarity([1, 1, 1], [1, 1, 1])).toBe(1);
		expect(envelopeSimilarity([0, 0, 0], [1, 1, 1])).toBe(0);
		expect(quantizeEnvelope([0, 0.5, 1])).toEqual([0, 128, 255]);
		expect(dequantizeEnvelope([0, 128, 255])).toEqual([0, 128 / 255, 1]);
		const long = Array.from({ length: 5000 }, () => 0.5);
		expect(quantizeEnvelope(long, 10)).toHaveLength(10);
		expect(quantizeEnvelope(long, 10)).toEqual(quantizeEnvelope(long, 10));
	});

	test("empty and short PCM/envelopes are safe", () => {
		expect(pcmToEnergyWindows(new Uint8Array(0), 0.5)).toEqual([]);
		expect(pcmToEnergyWindows(new Uint8Array([0, 0, 0]), 0.5).length).toBeLessThanOrEqual(1);
		expect(normalizeEnvelope([])).toEqual([]);
		expect(normalizeEnvelope([0.4, 0.4])).toEqual([0, 0]);
		expect(detectSegments([], [], OPTIONS)).toEqual({ intro: null, credits: null });
		expect(detectSegments([0.5, 0.5], [], OPTIONS)).toEqual({ intro: null, credits: null });
		expect(quantizeEnvelope([])).toEqual([]);
	});
});
