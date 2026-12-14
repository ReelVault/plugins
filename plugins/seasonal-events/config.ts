import { defineConfig, field, type InferConfig } from "@reelvault/sdk/plugin";

export const config = defineConfig({
	fallingSnow: field.boolean({
		label: { en: "Falling snow", pl: "Padający śnieg" },
		description: {
			en: "Snow falling over the whole page during winter events. Viewers who prefer reduced motion never see it.",
			pl: "Śnieg padający na całej stronie podczas zimowych eventów. Nie widzą go osoby, które wolą ograniczony ruch.",
		},
		default: false,
	}),
});

export type SeasonalEventsConfig = InferConfig<typeof config>;
