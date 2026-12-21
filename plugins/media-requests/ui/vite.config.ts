import { fileURLToPath } from "node:url";

import { defineConfig } from "vite";

export default defineConfig(({ mode }) => ({
	// The host loads this bundle in a plain browser context (no `process` global);
	// replace the React dev/prod switch at build time.
	define: {
		"process.env.NODE_ENV": JSON.stringify(mode),
	},
	build: {
		outDir: "dist",
		emptyOutDir: true,
		target: "es2022",
		lib: {
			entry: fileURLToPath(new URL("./src/index.tsx", import.meta.url)),
			formats: ["es"],
			fileName: () => "index.js",
		},
	},
}));
