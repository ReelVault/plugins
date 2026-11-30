/**
 * Pure signal analysis for intro/credits detection.
 *
 * No host, filesystem, network or clock access lives here: every function takes
 * plain data and returns plain data so the algorithm can be exercised with
 * synthetic PCM/envelopes in tests.
 */

export interface SegmentDetection {
	startSeconds: number;
	endSeconds: number;
	confidence: number;
}

export interface DetectionResult {
	intro: SegmentDetection | null;
	credits: SegmentDetection | null;
}

export interface SiblingEnvelope {
	mediaFileId: string;
	/** Normalized 0..1 energy envelope of a sibling episode. */
	envelope: readonly number[];
}

export interface DetectionOptions {
	windowSeconds: number;
	maxIntroSeconds: number;
	maxCreditsSeconds: number;
}

const MIN_INTRO_SECONDS = 5;
const MIN_CREDITS_SECONDS = 20;
const MIN_SIBLING_SIMILARITY = 0.75;
const MAX_INTRO_START_SECONDS = 10;
const SAMPLE_RATE_HZ = 16000;
const BYTES_PER_SAMPLE = 2;

function clamp(value: number, min = 0, max = 1): number {
	if (!Number.isFinite(value)) return min;
	return Math.min(max, Math.max(min, value));
}

function round(value: number): number {
	return Math.round(value * 100) / 100;
}

function mean(values: readonly number[]): number {
	if (values.length === 0) return 0;
	let total = 0;
	for (const value of values) total += value;
	return total / values.length;
}

/** Little-endian mono PCM 16-bit → per-window RMS values in 0..1. */
export function pcmToEnergyWindows(pcm: Uint8Array, windowSeconds: number, sampleRateHz: number = SAMPLE_RATE_HZ): number[] {
	if (!Number.isFinite(windowSeconds) || windowSeconds <= 0 || !Number.isFinite(sampleRateHz) || sampleRateHz <= 0) return [];

	const windowBytes = Math.max(1, Math.floor(windowSeconds * sampleRateHz)) * BYTES_PER_SAMPLE;
	const windows: number[] = [];
	for (let offset = 0; offset + BYTES_PER_SAMPLE <= pcm.byteLength; offset += windowBytes) {
		const end = Math.min(pcm.byteLength, offset + windowBytes);
		let sumSquares = 0;
		let count = 0;
		for (let index = offset; index + 1 < end; index += BYTES_PER_SAMPLE) {
			const low = pcm[index] ?? 0;
			const high = pcm[index + 1] ?? 0;
			const unsigned = low | (high << 8);
			const signed = unsigned > 32767 ? unsigned - 65536 : unsigned;
			const scaled = signed / 32768;
			sumSquares += scaled * scaled;
			count += 1;
		}
		if (count > 0) windows.push(clamp(Math.sqrt(sumSquares / count)));
	}

	return windows;
}

/** Min-max normalize an envelope to 0..1; a flat envelope becomes all zeros. */
export function normalizeEnvelope(windows: readonly number[]): number[] {
	if (windows.length === 0) return [];
	let min = Number.POSITIVE_INFINITY;
	let max = Number.NEGATIVE_INFINITY;
	for (const value of windows) {
		if (value < min) min = value;
		if (value > max) max = value;
	}
	if (!(Number.isFinite(min) && Number.isFinite(max))) return [];

	const span = max - min;
	if (span <= 1e-9) return windows.map(() => 0);
	return windows.map((value) => clamp((value - min) / span));
}

/** Quantize to 0..255 bytes for compact cached fingerprints. */
export function quantizeEnvelope(values: readonly number[], maxSamples = 2048): number[] {
	if (values.length === 0) return [];
	if (values.length <= maxSamples) return values.map((value) => Math.round(clamp(value) * 255));

	const limit = Math.max(1, maxSamples);
	const result: number[] = [];
	for (let index = 0; index < limit; index += 1) {
		const position = limit === 1 ? 0 : Math.round((index * (values.length - 1)) / (limit - 1));
		result.push(Math.round(clamp(values[position] ?? 0) * 255));
	}
	return result;
}

export function dequantizeEnvelope(values: readonly number[]): number[] {
	return values.map((value) => clamp(value / 255));
}

/** 1 for identical windows, 0 for maximally different ones. */
export function envelopeSimilarity(left: readonly number[], right: readonly number[]): number {
	const length = Math.min(left.length, right.length);
	if (length === 0) return 0;
	let totalDifference = 0;
	for (let index = 0; index < length; index += 1) {
		totalDifference += Math.abs((left[index] ?? 0) - (right[index] ?? 0));
	}
	return clamp(1 - (2 * totalDifference) / length);
}

/**
 * A recurring opening is a prefix shared by at least two sibling episodes.
 * With fewer than two comparable siblings the confidence is capped below 0.5,
 * so no marker is written instead of inventing an intro.
 */
export function detectIntro(
	current: readonly number[],
	siblings: readonly SiblingEnvelope[],
	options: DetectionOptions,
): SegmentDetection | null {
	const { windowSeconds, maxIntroSeconds } = options;
	if (!Number.isFinite(windowSeconds) || windowSeconds <= 0 || siblings.length === 0) return null;

	const minWindows = Math.max(2, Math.ceil(MIN_INTRO_SECONDS / windowSeconds));
	const maxWindows = Math.min(Math.floor(maxIntroSeconds / windowSeconds), Math.floor(current.length * 0.4));
	if (maxWindows < minWindows) return null;

	const maxStartWindows = Math.min(Math.floor(current.length * 0.1), Math.ceil(MAX_INTRO_START_SECONDS / windowSeconds));
	const siblingFactor = Math.min(1, siblings.length / 2);
	let best: { start: number; length: number; score: number; confidence: number } | undefined;

	for (let start = 0; start <= maxStartWindows; start += 1) {
		for (let length = minWindows; length <= maxWindows; length += 1) {
			if (start + length > current.length) break;

			const similarities: number[] = [];
			let comparable = true;
			for (const sibling of siblings) {
				if (sibling.envelope.length < start + length) {
					comparable = false;
					break;
				}
				similarities.push(envelopeSimilarity(current.slice(start, start + length), sibling.envelope.slice(start, start + length)));
			}
			if (!comparable || similarities.length === 0) continue;

			const lowest = Math.min(...similarities);
			if (lowest < MIN_SIBLING_SIMILARITY) continue;

			const average = mean(similarities);
			const base = 0.75 * average + 0.25 * lowest;
			const score = base + 0.05 * (length / maxWindows);
			if (best === undefined || score > best.score) {
				best = { start, length, score, confidence: clamp(base * siblingFactor) };
			}
		}
	}

	if (best === undefined) return null;
	return {
		startSeconds: round(best.start * windowSeconds),
		endSeconds: round((best.start + best.length) * windowSeconds),
		confidence: round(best.confidence),
	};
}

/** A sustained low-energy tail (with optional fade) near the end of the file. */
export function detectCredits(current: readonly number[], options: DetectionOptions): SegmentDetection | null {
	const { windowSeconds, maxCreditsSeconds } = options;
	if (!Number.isFinite(windowSeconds) || windowSeconds <= 0) return null;

	const minWindows = Math.max(2, Math.ceil(MIN_CREDITS_SECONDS / windowSeconds));
	const maxWindows = Math.min(Math.floor(maxCreditsSeconds / windowSeconds), Math.floor(current.length * 0.4));
	if (maxWindows < minWindows) return null;

	const bodyAverage = mean(current.slice(0, current.length - maxWindows));
	if (bodyAverage <= 1e-6) return null;

	let best: { start: number; length: number; confidence: number; score: number } | undefined;
	for (let length = minWindows; length <= maxWindows; length += 1) {
		const tail = current.slice(current.length - length);
		const ratio = mean(tail) / bodyAverage;
		if (ratio >= 0.5) continue;

		const lowScore = clamp(1 - ratio / 0.5);
		const half = Math.max(1, Math.floor(length / 2));
		const firstHalf = mean(tail.slice(0, half));
		const secondHalf = mean(tail.slice(half));
		const fadeScore = firstHalf > 1e-6 ? clamp((firstHalf - secondHalf) / firstHalf) : 0;
		const confidence = clamp(0.7 * lowScore + 0.3 * fadeScore);
		const score = confidence + 0.05 * (length / maxWindows);
		if (best === undefined || score > best.score) {
			best = { start: current.length - length, length, confidence, score };
		}
	}

	if (best === undefined) return null;
	return {
		startSeconds: round(best.start * windowSeconds),
		endSeconds: round((best.start + best.length) * windowSeconds),
		confidence: round(best.confidence),
	};
}

export function detectSegments(
	current: readonly number[],
	siblings: readonly SiblingEnvelope[],
	options: DetectionOptions,
): DetectionResult {
	return {
		intro: detectIntro(current, siblings, options),
		credits: detectCredits(current, options),
	};
}
