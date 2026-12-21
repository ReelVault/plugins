import { definePlugin } from "@reelvault/sdk/plugin";

import { config } from "./config";

// The looks are data: ui.json lists the event files, the server picks the running ones and the web app draws them.
export default definePlugin(config, {
	setup(host) {
		host.logger.info("Seasonal events plugin initialized");
	},
});
