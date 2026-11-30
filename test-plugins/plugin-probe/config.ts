import { defineConfig, field, type InferConfig } from "@reelvault/sdk/plugin";

export const config = defineConfig({
	verbose: field.boolean({
		label: "Verbose logging",
		description: "Log complete event payloads and route inputs instead of only their identifiers.",
		default: true,
	}),
	label: field.string({
		label: "Probe label",
		description: "Included in the /status summary and in lifecycle logs.",
		default: "plugin-probe",
	}),
});

export type PluginProbeConfig = InferConfig<typeof config>;
