import { describe, expect, test } from "bun:test";
import { createOmdbProvider } from "./provider";

describe("OMDb provider version", () => {
	test("reported version equals the packaged plugin.json version", async () => {
		const manifest: unknown = JSON.parse(await Bun.file(new URL("../plugin.json", import.meta.url)).text());
		const packagedVersion = typeof manifest === "object" && manifest !== null ? Reflect.get(manifest, "version") : undefined;
		expect(typeof packagedVersion).toBe("string");

		const provider = createOmdbProvider({ apiKey: "", plot: "full" });

		expect(provider.version).toBe(packagedVersion);
	});
});
