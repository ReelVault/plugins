import { defineConfig, field, type InferConfig } from "@reelvault/sdk/plugin";

export const config = defineConfig({
	verbose: field.boolean({
		label: "Verbose logging",
		description: "Log complete event payloads and route inputs instead of only their identifiers.",
		default: true,
	}),
	label: field.string({
		label: "Fixture label",
		description: "Included in GET /status and in lifecycle logs.",
		default: "kitchen-sink",
	}),
	webhookSecret: field.secret({
		label: "Webhook secret",
		description: "When set, POST /raw requires a valid HMAC signature over the exact raw body. Leave empty to skip verification.",
		default: "",
	}),
	enqueueOnReady: field.boolean({
		label: "Enqueue on media.file.ready",
		description: "Enqueue the harmless probe job when a media file becomes ready.",
		default: false,
	}),
});

export type KitchenSinkConfig = InferConfig<typeof config>;
