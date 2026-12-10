export interface TmdbCollectionPart {
	tmdbId: number;
	title: string;
	originalTitle: string | null;
	releaseDate: string | null;
	posterUrl: string | null;
}

/** The normalized TMDB collection kept in persistent plugin storage. */
export interface TmdbCollection {
	tmdbId: number;
	name: string;
	overview: string | null;
	posterUrl: string | null;
	backdropUrl: string | null;
	parts: TmdbCollectionPart[];
}

export interface CachedCollection {
	fetchedAt: number;
	collection: TmdbCollection;
}

export type PartStatus = "owned" | "no-file" | "missing";

export interface CollectionPart extends TmdbCollectionPart {
	status: PartStatus;
	metadataId: string | null;
	localTitle: string | null;
}

export interface CollectionGapsResponse {
	collection: {
		tmdbId: number;
		name: string;
		overview: string | null;
		posterUrl: string | null;
		backdropUrl: string | null;
		partCount: number;
		ownedCount: number;
		missingCount: number;
		incomplete: boolean;
		fetchedAt: string;
		cached: boolean;
	};
	parts: CollectionPart[];
}
