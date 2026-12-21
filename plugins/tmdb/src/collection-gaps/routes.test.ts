import { describe, expect, test } from "bun:test";

import { createPluginTestHost } from "@reelvault/sdk/testing";

import type { TmdbConfig } from "../../config";
import plugin from "../../index";

const CONFIG: TmdbConfig = {
	apiKey: "test-key",
	language: "en-US",
	searchLanguage: "en-US",
	fallbackLanguage: "en-US",
	cacheHours: 12,
};

type Host = Parameters<NonNullable<typeof plugin.setup>>[0];

const USER = { id: "user-1", role: "user", profileId: "profile-1" };
const ADMIN = { id: "admin-1", role: "admin", profileId: "profile-admin" };

async function startPlugin() {
	const host = createPluginTestHost({ ...CONFIG });
	await plugin.setup(host as unknown as Host);
	return host;
}

describe("TMDB collection gaps access", () => {
	test("the page manifest is admin-only like the routes behind it", async () => {
		const manifest: unknown = await Bun.file(new URL("../../ui.json", import.meta.url)).json();
		const pages = typeof manifest === "object" && manifest !== null ? Reflect.get(manifest, "pages") : undefined;
		const page = Array.isArray(pages)
			? pages.find((entry: unknown) => typeof entry === "object" && entry !== null && Reflect.get(entry, "id") === "collection-gaps")
			: undefined;

		expect(page).toEqual(expect.objectContaining({ id: "collection-gaps", adminOnly: true }));
	});

	test("regular users are refused by both collection-gaps routes", async () => {
		const host = await startPlugin();

		await expect(host.callRoute("GET", "/collection-gaps/status", { user: USER })).rejects.toMatchObject({
			code: "plugin.route_forbidden",
		});
		await expect(host.callRoute("GET", "/collection-gaps/collections/12/gaps", { user: USER })).rejects.toMatchObject({
			code: "plugin.route_forbidden",
		});
	});

	test("administrators reach the status route and validation on the gaps route", async () => {
		const host = await startPlugin();

		const status = await host.callRoute("GET", "/collection-gaps/status", { user: ADMIN });
		expect(status.status).toBe(200);
		expect(status.body).toEqual({ configured: true, language: "en-US", cacheHours: 12 });

		const invalid = await host.callRoute("GET", "/collection-gaps/collections/not-a-number/gaps", { user: ADMIN });
		expect(invalid.status).toBe(400);
		expect(invalid.body).toMatchObject({ code: "collection-gaps.invalid_tmdb_id" });
	});
});
