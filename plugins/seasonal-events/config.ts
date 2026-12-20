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
	fallingBats: field.boolean({
		label: { en: "Falling bats", pl: "Latające nietoperze" },
		description: {
			en: "Bats flying over the whole page during Halloween. Viewers who prefer reduced motion never see them.",
			pl: "Nietoperze latające nad całą stroną w Halloween. Nie widzą ich osoby, które wolą ograniczony ruch.",
		},
		default: false,
	}),
	eventOverride: field.select({
		label: { en: "Seasonal event override", pl: "Ręczne nadpisanie eventu" },
		description: {
			en: "Automatic follows each event's dates. Pick an event to show it all year, or None to hide every event.",
			pl: "Automatycznie kieruje się datami każdego eventu. Wybierz event, żeby pokazać go przez cały rok, albo Żaden, żeby ukryć wszystkie.",
		},
		options: [
			{ label: { en: "Automatic", pl: "Automatycznie" }, value: "auto" },
			{ label: { en: "None", pl: "Żaden" }, value: "none" },
			{ label: { en: "Christmas", pl: "Święta" }, value: "christmas" },
			{ label: { en: "Halloween", pl: "Halloween" }, value: "halloween" },
		],
		default: "auto",
	}),
});

export type SeasonalEventsConfig = InferConfig<typeof config>;
