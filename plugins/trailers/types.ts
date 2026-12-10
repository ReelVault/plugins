import type { ProviderMediaType } from "@reelvault/sdk/plugin";
export interface TrailerInfo {
	metadataId: string;
	title: string;
	mediaType: ProviderMediaType;
	trailerKey: string;
	trailerUrl: string;
	site: "YouTube";
	name: string;
	official: boolean;
	language: string;
	cachedAt: string;
}

export interface TrailersStats {
	cachedCount: number;
	moviesCount: number;
	showsCount: number;
}
