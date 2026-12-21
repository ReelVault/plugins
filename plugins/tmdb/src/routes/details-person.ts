import type { ProviderPersonResult } from "@reelvault/sdk/plugin";

import { type TMDBApi, toLanguage } from "../tmdb";

const FALLBACK_LANGUAGE = "en-US";

/**
 * Person details in the requested language. TMDB often has no translated
 * biography, so an empty one is fetched once more in English (at most two requests).
 */
export async function getDetailsPerson(api: TMDBApi, id: string, hintLanguage?: string): Promise<ProviderPersonResult | null> {
	const personId = Number(id);
	const language = toLanguage(hintLanguage ?? api.language);
	const details = await api.client.people.details({ person_id: personId, language });

	let biography = details.biography?.trim() ? details.biography : undefined;
	if (!biography && language !== FALLBACK_LANGUAGE) {
		const english = await api.client.people.details({ person_id: personId, language: toLanguage(FALLBACK_LANGUAGE) });
		biography = english.biography?.trim() ? english.biography : undefined;
	}

	return {
		externalId: id,
		name: details.name,
		biography,
		birthday: details.birthday,
		gender: api.getGender(details.gender),
		popularity: details.popularity,
		profilePath: api.getImagePath(details.profile_path),
	};
}
