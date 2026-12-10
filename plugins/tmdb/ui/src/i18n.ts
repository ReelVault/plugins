/** Every string rendered by the page lives in this dictionary, in both locales. */
export interface Messages {
	kicker: string;
	title: string;
	refresh: string;
	checking: string;
	checkingCard: string;
	setupTitle: string;
	setupBody: string;
	openSettings: string;
	showComplete: string;
	filterPlaceholder: string;
	clearFilter: string;
	filterCount: string;
	statIncomplete: string;
	statMissing: string;
	statOwnedTotal: string;
	ownedOf: string;
	progressLabel: string;
	missingBadge: string;
	complete: string;
	missingTitles: string;
	showMissing: string;
	hideMissing: string;
	statusMissing: string;
	statusNoFile: string;
	openCollection: string;
	openMovie: string;
	onTmdb: string;
	cardError: string;
	retry: string;
	noCollectionsTitle: string;
	noCollectionsBody: string;
	noMatches: string;
	loadError: string;
	errorApiKeyMissing: string;
	errorAuth: string;
	errorNotFound: string;
	errorUnavailable: string;
	errorInvalidId: string;
	errorGeneric: string;
	footer: string;
}

const EN: Messages = {
	kicker: "Your library",
	title: "Collection gaps",
	refresh: "Refresh",
	checking: "Checking collections… {done} / {total}",
	checkingCard: "Checking…",
	setupTitle: "TMDB API key required",
	setupBody:
		"Add a TMDB API v3 key or v4 read access token in the plugin settings to see which collections are missing titles. It is the same key the TMDB metadata provider uses.",
	openSettings: "Open plugin settings",
	showComplete: "Show complete collections",
	filterPlaceholder: "Filter collections…",
	clearFilter: "Clear filter",
	filterCount: "{count} of {total} collections",
	statIncomplete: "Incomplete collections",
	statMissing: "Missing titles",
	statOwnedTotal: "Owned / total titles",
	ownedOf: "{owned} / {total} owned ({percent}%)",
	progressLabel: "Collection progress",
	missingBadge: "{count} missing",
	complete: "Complete",
	missingTitles: "Missing titles",
	showMissing: "Show missing titles",
	hideMissing: "Hide missing titles",
	statusMissing: "Missing",
	statusNoFile: "No file",
	openCollection: "Open collection on TMDB",
	openMovie: "Open movie on TMDB",
	onTmdb: "TMDB",
	cardError: "Could not check this collection.",
	retry: "Retry",
	noCollectionsTitle: "No TMDB collections found",
	noCollectionsBody: "Refresh your library metadata so the TMDB provider writes collection ids, then check again.",
	noMatches: "No collections match your filter.",
	loadError: "Could not load the collection list.",
	errorApiKeyMissing: "The plugin has no TMDB API key configured.",
	errorAuth: "TMDB rejected the API key. Check the key in plugin settings.",
	errorNotFound: "This collection is not available on TMDB.",
	errorUnavailable: "TMDB is unavailable right now. Try again later.",
	errorInvalidId: "This collection has an invalid TMDB id.",
	errorGeneric: "Something went wrong.",
	footer: "This product uses the TMDB API but is not endorsed or certified by TMDB.",
};

const PL: Messages = {
	kicker: "Twoja biblioteka",
	title: "Braki w kolekcjach",
	refresh: "Odśwież",
	checking: "Sprawdzanie kolekcji… {done} / {total}",
	checkingCard: "Sprawdzanie…",
	setupTitle: "Wymagany klucz API TMDB",
	setupBody:
		"Dodaj klucz API TMDB v3 lub token dostępu v4 w ustawieniach wtyczki, aby zobaczyć, w których kolekcjach brakuje tytułów. To ten sam klucz, którego używa dostawca metadanych TMDB.",
	openSettings: "Otwórz ustawienia wtyczki",
	showComplete: "Pokaż kompletne kolekcje",
	filterPlaceholder: "Filtruj kolekcje…",
	clearFilter: "Wyczyść filtr",
	filterCount: "{count} z {total} kolekcji",
	statIncomplete: "Niekompletne kolekcje",
	statMissing: "Brakujące tytuły",
	statOwnedTotal: "Posiadane / wszystkie tytuły",
	ownedOf: "{owned} / {total} posiadanych ({percent}%)",
	progressLabel: "Postęp kolekcji",
	missingBadge: "Brakuje {count}",
	complete: "Kompletna",
	missingTitles: "Brakujące tytuły",
	showMissing: "Pokaż brakujące tytuły",
	hideMissing: "Ukryj brakujące tytuły",
	statusMissing: "Brakuje",
	statusNoFile: "Brak pliku",
	openCollection: "Otwórz kolekcję na TMDB",
	openMovie: "Otwórz film na TMDB",
	onTmdb: "TMDB",
	cardError: "Nie udało się sprawdzić tej kolekcji.",
	retry: "Spróbuj ponownie",
	noCollectionsTitle: "Nie znaleziono kolekcji TMDB",
	noCollectionsBody: "Odśwież metadane biblioteki, aby dostawca TMDB zapisał identyfikatory kolekcji, a następnie sprawdź ponownie.",
	noMatches: "Żadna kolekcja nie pasuje do filtra.",
	loadError: "Nie udało się wczytać listy kolekcji.",
	errorApiKeyMissing: "Wtyczka nie ma skonfigurowanego klucza API TMDB.",
	errorAuth: "TMDB odrzucił klucz API. Sprawdź klucz w ustawieniach wtyczki.",
	errorNotFound: "Ta kolekcja nie jest dostępna na TMDB.",
	errorUnavailable: "TMDB jest teraz niedostępne. Spróbuj ponownie później.",
	errorInvalidId: "Ta kolekcja ma nieprawidłowy identyfikator TMDB.",
	errorGeneric: "Coś poszło nie tak.",
	footer: "Ten produkt korzysta z API TMDB, ale nie jest zatwierdzony ani certyfikowany przez TMDB.",
};

export type TranslationParams = Record<string, string | number>;
export type Translator = (key: keyof Messages, params?: TranslationParams) => string;

/** Host locale (`pl…` → Polish, anything else → English) with `{token}` interpolation. */
export function createTranslator(locale: string): Translator {
	const messages = locale.toLowerCase().startsWith("pl") ? PL : EN;
	return (key, params) => {
		const template = messages[key];
		if (!params) return template;
		return template.replace(/\{(\w+)\}/g, (_match, name: string) => {
			const value = params[name];
			return value === undefined ? "" : String(value);
		});
	};
}
