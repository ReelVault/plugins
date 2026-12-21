import { describe, expect, mock, test } from "bun:test";

import type { TMDBApi } from "../tmdb";
import { getDetailsPerson } from "./details-person";

interface PersonResponse {
	name: string;
	biography?: string;
	birthday?: string;
	gender: number;
	popularity: number;
	profile_path?: string;
}

const GENDERS: Record<number, string> = { 1: "female", 2: "male" };

function fakeApi(responses: Record<string, PersonResponse>) {
	const details = mock(({ language }: { person_id: number; language: string }) => {
		const response = responses[language];
		return response ? Promise.resolve(response) : Promise.reject(new Error(`no response for ${language}`));
	});
	const api = {
		language: "pl-PL",
		client: { people: { details } },
		getImagePath: (path?: string | null) => (path ? `https://image.tmdb.org/t/p/original${path}` : undefined),
		getGender: (gender: number | undefined | null) => GENDERS[gender ?? 0] ?? "other",
	} as unknown as TMDBApi;
	return { api, details };
}

const base = { name: "Ada Lovelace", gender: 1, popularity: 4.2, birthday: "1815-12-10", profile_path: "/ada.jpg" };

describe("getDetailsPerson", () => {
	test("maps the requested-language person and makes one request", async () => {
		const { api, details } = fakeApi({ "pl-PL": { ...base, biography: "Matematyczka." } });

		const result = await getDetailsPerson(api, "123", "pl-PL");

		expect(result).toEqual({
			externalId: "123",
			name: "Ada Lovelace",
			biography: "Matematyczka.",
			birthday: "1815-12-10",
			gender: "female",
			popularity: 4.2,
			profilePath: "https://image.tmdb.org/t/p/original/ada.jpg",
		});
		expect(details).toHaveBeenCalledTimes(1);
		expect(details.mock.calls[0]?.[0]).toEqual({ person_id: 123, language: "pl-PL" });
	});

	test("uses the configured language when no hint is given", async () => {
		const { api, details } = fakeApi({ "pl-PL": { ...base, biography: "Bio" } });

		await getDetailsPerson(api, "123");

		expect(details.mock.calls[0]?.[0]).toEqual({ person_id: 123, language: "pl-PL" });
	});

	test("falls back to one English request when the biography is empty", async () => {
		const { api, details } = fakeApi({
			"pl-PL": { ...base, biography: "  " },
			"en-US": { ...base, biography: "English bio" },
		});

		const result = await getDetailsPerson(api, "123", "pl-PL");

		expect(result?.biography).toBe("English bio");
		expect(details).toHaveBeenCalledTimes(2);
		expect(details.mock.calls[1]?.[0]).toEqual({ person_id: 123, language: "en-US" });
	});

	test("leaves biography undefined when neither language has one", async () => {
		const { api, details } = fakeApi({
			"pl-PL": { ...base },
			"en-US": { ...base },
		});

		const result = await getDetailsPerson(api, "123", "pl-PL");

		expect(result?.biography).toBeUndefined();
		expect(details).toHaveBeenCalledTimes(2);
	});

	test("does not repeat the request when the requested language is already English", async () => {
		const { api, details } = fakeApi({ "en-US": { ...base } });

		const result = await getDetailsPerson(api, "123", "en-US");

		expect(result?.biography).toBeUndefined();
		expect(details).toHaveBeenCalledTimes(1);
	});
});
