import { describe, expect, test } from "bun:test";

import { createPluginTestHost } from "@reelvault/sdk/testing";

import type { TrailersConfig } from "./config";
import plugin from "./index";

const CONFIG: TrailersConfig = { apiKey: "", preferredLanguage: "en-US" };

type Host = Parameters<NonNullable<typeof plugin.setup>>[0];

const USER = { id: "alice", role: "user", profileId: "alice-profile" };
const ADMIN = { id: "admin", role: "admin", profileId: "admin-profile" };

async function startPlugin() {
	const host = createPluginTestHost({ ...CONFIG });
	await plugin.setup(host as unknown as Host);
	return host;
}

describe("trailers routes", () => {
	test("a title query without a configured TMDB key is cached as not found without any network call", async () => {
		const host = await startPlugin();
		const fetchCalls: string[] = [];
		Object.assign(host.http, {
			fetch: (input: string | URL) => {
				fetchCalls.push(String(input));
				return Promise.reject(new Error("network must not be used"));
			},
		});

		const response = await host.callRoute("GET", "/trailer", { user: USER, query: { title: "Missing title" } });

		expect(response.status).toBe(200);
		expect(response.body).toMatchObject({ found: false });
		expect(fetchCalls).toEqual([]);
		expect(await host.storage.list("trailer_title_")).toHaveLength(1);
	});

	test("the trailer route requires a metadata id, title or tmdb id", async () => {
		const host = await startPlugin();

		const response = await host.callRoute("GET", "/trailer", { user: USER, query: {} });

		expect(response.status).toBe(200);
		expect(response.body).toEqual({ found: false, code: "trailer.params_required" });
	});

	test("trailer route schemas reject oversized query strings and stats is admin-only", async () => {
		const host = await startPlugin();

		await expect(host.callRoute("GET", "/trailer", { user: USER, query: { title: "x".repeat(501) } })).rejects.toMatchObject({
			code: "plugin.route_request_invalid",
		});
		await expect(host.callRoute("GET", "/stats", { user: USER })).rejects.toMatchObject({ code: "plugin.route_forbidden" });
		const stats = await host.callRoute("GET", "/stats", { user: ADMIN });
		expect(stats.status).toBe(200);
		expect(stats.body).toMatchObject({ cachedCount: 0, moviesCount: 0, showsCount: 0, config: { preferredLanguage: "en-US" } });
	});
});
