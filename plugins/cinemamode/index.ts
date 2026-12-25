import { definePlugin, ok, type PluginHttpResponse, t } from "@reelvault/sdk/plugin";

import { config } from "./config";
import { PreRollManager } from "./src/pre-roll.manager";
import type { PreRollResponse } from "./types";

/** Custom plugin error codes are accepted on the wire but not in the SDK's catalogued ErrorCode union. */
function failWithCode(
	status: number,
	code: string,
	params?: Readonly<Record<string, string | number | boolean | null | undefined>>,
): PluginHttpResponse {
	const defined = params ? Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined)) : undefined;
	return {
		status,
		body: {
			type: "about:blank",
			status,
			statusCode: status,
			code,
			...(defined && Object.keys(defined).length > 0 ? { params: defined } : {}),
		},
	};
}

/** `pre_roll_<id>` must stay within the 128-character plugin storage key cap. */
const MAX_MEDIA_FILE_ID_CHARS = 119;
const PreRollQuerySchema = t.Object({ mediaFileId: t.String({ minLength: 1, maxLength: MAX_MEDIA_FILE_ID_CHARS }) });

export default definePlugin(config, {
	async setup(host) {
		const manager = new PreRollManager(host, host.config);

		host.logger.info("Cinemamode plugin initialized", {
			enabled: host.config.enabled,
			trailerCount: host.config.trailerCount,
			libraryOnly: host.config.libraryOnly,
		});

		// Declared in ui.json as playbackPreRoll — the player consults this route
		// before starting playback and plays the returned trailers first.
		await host.routes.register({
			method: "GET",
			path: "/pre-roll",
			access: "user",
			query: PreRollQuerySchema,
			handler: async ({ query }) => {
				const mediaFileId = typeof query.mediaFileId === "string" ? query.mediaFileId : "";
				if (!mediaFileId) return failWithCode(400, "invalid_request", { field: "mediaFileId" });

				const result: PreRollResponse = await manager.getPreRoll(mediaFileId);
				return ok(result);
			},
		});

		// Admin diagnostics: what the overlay would play for a given file right now.
		await host.routes.register({
			method: "GET",
			path: "/preview",
			access: "admin",
			query: PreRollQuerySchema,
			handler: async ({ query }) => {
				const mediaFileId = typeof query.mediaFileId === "string" ? query.mediaFileId : "";
				if (!mediaFileId) return failWithCode(400, "invalid_request", { field: "mediaFileId" });

				const result: PreRollResponse = await manager.getPreRoll(mediaFileId);
				return ok({
					...result,
					config: { enabled: host.config.enabled, trailerCount: host.config.trailerCount, libraryOnly: host.config.libraryOnly },
				});
			},
		});
	},
});
