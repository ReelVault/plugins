import { defineConfig, field, type InferConfig } from "@reelvault/sdk/plugin";

export const DEFAULTS = {
	autoRun: true,
	minConfidence: 0.6,
	maxIntroSeconds: 180,
	maxCreditsSeconds: 300,
	analysisWindowSeconds: 0.5,
	verbose: false,
} as const;

export const config = defineConfig({
	autoRun: field.boolean({
		label: "Analyze automatically",
		description: "Enqueue an analysis when a media file becomes ready or its technical data changes.",
		default: DEFAULTS.autoRun,
	}),
	minConfidence: field.number({
		label: "Minimum confidence",
		description: "Only write intro/credits markers at or above this score (0–1).",
		default: DEFAULTS.minConfidence,
		min: 0,
		max: 1,
		step: 0.05,
	}),
	maxIntroSeconds: field.number({
		label: "Maximum intro length (seconds)",
		description: "Upper bound for a detected opening segment.",
		default: DEFAULTS.maxIntroSeconds,
		min: 0,
	}),
	maxCreditsSeconds: field.number({
		label: "Maximum credits length (seconds)",
		description: "Upper bound for a detected end-credits segment.",
		default: DEFAULTS.maxCreditsSeconds,
		min: 0,
	}),
	analysisWindowSeconds: field.number({
		label: "Analysis window (seconds)",
		description: "Energy-envelope resolution. Cached fingerprints must use the same value to be comparable.",
		default: DEFAULTS.analysisWindowSeconds,
		min: 0.05,
		step: 0.05,
	}),
	verbose: field.boolean({
		label: "Verbose logging",
		description: "Log per-file analysis decisions in addition to job summaries.",
		default: DEFAULTS.verbose,
	}),
});

export type IntroDetectConfig = InferConfig<typeof config>;
