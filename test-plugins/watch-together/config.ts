import { defineConfig, field, type InferConfig } from "@reelvault/sdk/plugin";

export const DEFAULTS = {
	maxMembers: 8,
	allowChat: true,
	requireReady: true,
	driftToleranceSeconds: 0.5,
	inviteTtlMinutes: 60,
} as const;

export const config = defineConfig({
	maxMembers: field.number({
		label: "Maximum members per room",
		description: "Upper bound for one watch-together room, including the host.",
		default: DEFAULTS.maxMembers,
		min: 2,
		max: 64,
	}),
	allowChat: field.boolean({
		label: "Allow room chat",
		description: "Let room members send short, rate-limited chat messages.",
		default: DEFAULTS.allowChat,
	}),
	requireReady: field.boolean({
		label: "Require ready state",
		description: "Track a per-member ready flag and publish the all-ready flag with room events.",
		default: DEFAULTS.requireReady,
	}),
	driftToleranceSeconds: field.number({
		label: "Drift tolerance (seconds)",
		description: "Clients only seek when their playhead differs from the computed server target by more than this value.",
		default: DEFAULTS.driftToleranceSeconds,
		min: 0,
		max: 30,
		step: 0.1,
	}),
	inviteTtlMinutes: field.number({
		label: "Room and invite TTL (minutes)",
		description: "Invite links expire after this many minutes; idle rooms are closed after the same period.",
		default: DEFAULTS.inviteTtlMinutes,
		min: 1,
		max: 1440,
	}),
});

export type WatchTogetherConfig = InferConfig<typeof config>;
