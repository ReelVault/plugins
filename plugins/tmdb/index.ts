import { definePlugin } from "@reelvault/sdk/plugin";

import { config } from "./config";
import { registerCollectionGapsRoutes } from "./src/collection-gaps/routes";
import { createTmdbProvider } from "./src/provider";

export default definePlugin(config, {
	async setup(host) {
		await host.providers.register(createTmdbProvider(host.config));
		await registerCollectionGapsRoutes(host);
		host.logger.info("TMDB metadata plugin initialized");
	},
});
