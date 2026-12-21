import type { PluginUiHost } from "@reelvault/sdk/ui";
import { useEffect, useRef, useState } from "react";

import { type CollectionGapsResponse, createApi, describeApiError, LocalCollectionsError, type LocalTmdbCollection } from "./api";
import { createTranslator, type Translator } from "./i18n";

const PLUGIN_ID = "org.reelvault.tmdb";
const CONCURRENCY = 4;

interface CardResult {
	collection: LocalTmdbCollection;
	data?: CollectionGapsResponse;
	error?: string;
	loading?: boolean;
}

type Phase = "loading" | "ready" | "error";

/** Changing the token restarts the load; `force` forwards refresh=true to the route. */
interface RunConfig {
	token: number;
	force: boolean;
}

/** Fire-and-forget runner: unexpected rejections are logged, never unhandled. */
async function settle(task: Promise<unknown>): Promise<void> {
	try {
		await task;
	} catch (error: unknown) {
		console.error("Collection Gaps background task failed", error);
	}
}

interface CardProps {
	result: CardResult;
	expanded: boolean;
	translator: Translator;
	onToggle: (tmdbId: number) => void;
	onRetry: (tmdbId: number) => void;
}

function CollectionCard({ result, expanded, translator: t, onToggle, onRetry }: CardProps) {
	const { collection, data, error, loading } = result;
	const name = data ? data.collection.name || collection.name : collection.name;
	const posterUrl = data?.collection.posterUrl ?? data?.parts.find((part) => part.posterUrl !== null)?.posterUrl ?? null;
	const partCount = data?.collection.partCount ?? 0;
	const ownedCount = data?.collection.ownedCount ?? 0;
	const percent = partCount > 0 ? Math.round((ownedCount / partCount) * 100) : 100;
	const missingParts = data?.parts.filter((part) => part.status !== "owned") ?? [];
	const partsId = `cg-parts-${collection.tmdbId}`;

	return (
		<article className="cg-card">
			<div className="cg-card__head">
				<div className="cg-card__poster">
					{posterUrl ? <img src={posterUrl} alt="" loading="lazy" /> : <span aria-hidden="true">{name.charAt(0)}</span>}
				</div>
				<div className="cg-card__body">
					<div className="cg-card__titlerow">
						<h3 className="cg-card__title">{name}</h3>
						<a
							className="cg-link"
							href={`https://www.themoviedb.org/collection/${collection.tmdbId}`}
							target="_blank"
							rel="noopener noreferrer"
							aria-label={`${t("openCollection")}: ${name}`}
						>
							{t("onTmdb")} ↗
						</a>
					</div>

					{loading && !data && !error ? (
						<p className="cg-card__pending">
							<span className="cg-spinner" aria-hidden="true" />
							{t("checkingCard")}
						</p>
					) : null}
					{error ? (
						<div className="cg-card__error" role="alert">
							<p>{t("cardError")}</p>
							<p className="cg-card__errorcode">{error}</p>
							<button type="button" className="cg-button cg-button--compact" onClick={() => onRetry(collection.tmdbId)}>
								{t("retry")}
							</button>
						</div>
					) : null}
					{data ? (
						<>
							<div className="cg-progress">
								<div
									className="cg-progress__bar"
									role="progressbar"
									aria-label={t("progressLabel")}
									aria-valuemin={0}
									aria-valuemax={100}
									aria-valuenow={percent}
								>
									<span style={{ width: `${percent}%` }} />
								</div>
								<span className="cg-progress__label">{t("ownedOf", { owned: ownedCount, total: partCount, percent })}</span>
							</div>
							<span className={`cg-badge ${data.collection.incomplete ? "cg-badge--missing" : "cg-badge--complete"}`}>
								{data.collection.incomplete ? t("missingBadge", { count: data.collection.missingCount }) : t("complete")}
							</span>
						</>
					) : null}
				</div>
			</div>

			{data && missingParts.length > 0 ? (
				<div className="cg-card__parts">
					<button
						type="button"
						className="cg-disclosure"
						aria-expanded={expanded}
						aria-controls={partsId}
						onClick={() => onToggle(collection.tmdbId)}
					>
						{t(expanded ? "hideMissing" : "showMissing")}
						<span className="cg-disclosure__count">{missingParts.length}</span>
					</button>
					{expanded ? (
						<ul className="cg-parts" id={partsId}>
							{missingParts.map((part) => {
								const partName = part.localTitle ?? part.title;
								const year = part.releaseDate?.slice(0, 4) ?? "";
								return (
									<li className="cg-part" key={part.tmdbId}>
										<div className="cg-part__poster">
											{part.posterUrl ? (
												<img src={part.posterUrl} alt="" loading="lazy" />
											) : (
												<span aria-hidden="true">{partName.charAt(0)}</span>
											)}
										</div>
										<div className="cg-part__info">
											<span className="cg-part__title">{partName}</span>
											{year ? <span className="cg-part__year">{year}</span> : null}
										</div>
										<span className={`cg-badge cg-badge--${part.status === "no-file" ? "no-file" : "missing"}`}>
											{part.status === "no-file" ? t("statusNoFile") : t("statusMissing")}
										</span>
										<a
											className="cg-link cg-part__link"
											href={`https://www.themoviedb.org/movie/${part.tmdbId}`}
											target="_blank"
											rel="noopener noreferrer"
											aria-label={`${t("openMovie")}: ${partName}`}
										>
											{t("onTmdb")} ↗
										</a>
									</li>
								);
							})}
						</ul>
					) : null}
				</div>
			) : null}
			{data && missingParts.length === 0 ? <p className="cg-card__complete">{t("complete")}</p> : null}
		</article>
	);
}

export function CollectionGapsPage({ host }: { host: PluginUiHost }) {
	const [locale, setLocale] = useState(host.context.locale);
	const [phase, setPhase] = useState<Phase>("loading");
	const [configured, setConfigured] = useState(false);
	const [loadError, setLoadError] = useState("");
	const [results, setResults] = useState<CardResult[]>([]);
	const [collectionCount, setCollectionCount] = useState(0);
	const [done, setDone] = useState(0);
	const [showComplete, setShowComplete] = useState(false);
	const [filter, setFilter] = useState("");
	const [expanded, setExpanded] = useState<Record<number, boolean>>({});

	const controllersRef = useRef<Set<AbortController>>(new Set());
	const tasksRef = useRef<Set<Promise<void>>>(new Set());
	const [runConfig, setRunConfig] = useState<RunConfig>({ token: 0, force: false });
	const t = createTranslator(locale);

	useEffect(() => {
		let disposed = false;
		const isDisposed = (): boolean => disposed;
		const controller = new AbortController();
		const isAborted = (): boolean => controller.signal.aborted;
		const controllers = controllersRef.current;
		controllers.add(controller);
		const api = createApi(host);
		const translator = createTranslator(locale);

		const run = async (): Promise<void> => {
			try {
				const status = await api.status();
				if (isDisposed()) return;
				setConfigured(status.configured);
				if (!status.configured) {
					setCollectionCount(0);
					setResults([]);
					setPhase("ready");
					return;
				}

				setPhase("loading");
				setDone(0);
				setResults([]);
				let collections: LocalTmdbCollection[];
				try {
					collections = await api.localCollections(controller.signal);
				} catch (error) {
					if (isDisposed()) return;
					setLoadError(error instanceof LocalCollectionsError ? translator("loadError") : describeApiError(error, translator));
					setPhase("error");
					return;
				}
				if (isDisposed()) return;

				setCollectionCount(collections.length);
				if (collections.length === 0) {
					setResults([]);
					setPhase("ready");
					return;
				}
				setResults(collections.map((collection) => ({ collection, loading: true })));

				const outcomes: Array<CardResult | null> = Array.from({ length: collections.length }, () => null);
				const refresh = runConfig.force;
				let next = 0;
				let finished = 0;
				const worker = async (): Promise<void> => {
					while (next < collections.length) {
						if (isDisposed() || isAborted()) return;
						const slot = next++;
						const item = collections[slot];
						if (!item) return;
						let outcome: CardResult;
						try {
							const data = await api.gaps(item.tmdbId, refresh);
							outcome = { collection: item, data };
						} catch (error) {
							outcome = { collection: item, error: describeApiError(error, translator) };
						}
						if (isDisposed() || isAborted()) return;
						outcomes[slot] = outcome;
						finished++;
						setDone(finished);
						setResults(collections.map((collection, index) => outcomes[index] ?? { collection, loading: true }));
					}
				};
				await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
				if (isDisposed()) return;
				setPhase("ready");
			} catch (error) {
				if (isDisposed()) return;
				setLoadError(describeApiError(error, translator));
				setPhase("error");
			}
		};

		tasksRef.current.add(settle(run()));
		return () => {
			disposed = true;
			controller.abort();
			controllers.delete(controller);
		};
	}, [host, locale, runConfig]);

	useEffect(() => host.onContext((context) => setLocale(context.locale)), [host]);

	useEffect(() => {
		const controllers = controllersRef.current;
		const tasks = tasksRef.current;
		return () => {
			for (const controller of controllers) controller.abort();
			controllers.clear();
			tasks.clear();
		};
	}, []);

	const reload = (force: boolean): void => {
		setRunConfig((current) => ({ token: current.token + 1, force }));
		setResults([]);
		setDone(0);
		setPhase("loading");
	};

	const retryCard = (tmdbId: number): void => {
		const item = results.find((entry) => entry.collection.tmdbId === tmdbId);
		if (!item) return;
		setResults((current) =>
			current.map((entry) => (entry.collection.tmdbId === tmdbId ? { collection: entry.collection, loading: true } : entry)),
		);
		const controller = new AbortController();
		controllersRef.current.add(controller);
		const retryRequest = async (): Promise<void> => {
			try {
				const data = await createApi(host).gaps(tmdbId, true);
				if (controller.signal.aborted) return;
				setResults((current) =>
					current.map((entry) => (entry.collection.tmdbId === tmdbId ? { collection: entry.collection, data } : entry)),
				);
			} catch (error) {
				if (controller.signal.aborted) return;
				setResults((current) =>
					current.map((entry) =>
						entry.collection.tmdbId === tmdbId ? { collection: entry.collection, error: describeApiError(error, t) } : entry,
					),
				);
			} finally {
				controllersRef.current.delete(controller);
			}
		};
		tasksRef.current.add(settle(retryRequest()));
	};

	const toggleCard = (tmdbId: number): void => {
		setExpanded((current) => ({ ...current, [tmdbId]: current[tmdbId] === false }));
	};

	const query = filter.trim().toLocaleLowerCase();
	const visible = results
		.filter((entry) => (entry.data && !showComplete ? entry.data.collection.incomplete : true))
		.filter((entry) => {
			if (!query) return true;
			const haystack = [
				entry.collection.name,
				entry.data?.collection.name ?? "",
				...(entry.data?.parts.map((part) => part.localTitle ?? part.title) ?? []),
			];
			return haystack.some((value) => value.toLocaleLowerCase().includes(query));
		})
		.toSorted((a, b) => {
			const aIncomplete = a.data?.collection.incomplete ? 1 : 0;
			const bIncomplete = b.data?.collection.incomplete ? 1 : 0;
			const missingDiff = (b.data?.collection.missingCount ?? 0) - (a.data?.collection.missingCount ?? 0);
			return bIncomplete - aIncomplete || missingDiff || a.collection.name.localeCompare(b.collection.name);
		});

	let incompleteCount = 0;
	let missingTotal = 0;
	let ownedTotal = 0;
	let partsTotal = 0;
	for (const entry of results) {
		const collection = entry.data?.collection;
		if (!collection) continue;
		partsTotal += collection.partCount;
		ownedTotal += collection.ownedCount;
		missingTotal += collection.missingCount;
		if (collection.incomplete) incompleteCount++;
	}

	return (
		<div className="cg-page">
			<header className="cg-header">
				<div>
					<span className="cg-kicker">{t("kicker")}</span>
					<h1 className="cg-title">{t("title")}</h1>
				</div>
				{configured ? (
					<button type="button" className="cg-button cg-button--outline" onClick={() => reload(true)} disabled={phase === "loading"}>
						{t("refresh")}
					</button>
				) : null}
			</header>

			{phase === "loading" && configured ? (
				<p className="cg-progressline" role="status" aria-live="polite">
					{t("checking", { done, total: collectionCount })}
				</p>
			) : null}

			{phase === "error" ? (
				<section className="cg-state" role="alert">
					<p>{loadError}</p>
					<button type="button" className="cg-button cg-button--primary" onClick={() => reload(false)}>
						{t("retry")}
					</button>
				</section>
			) : null}

			{phase === "ready" && !configured ? (
				<section className="cg-setup">
					<h2>{t("setupTitle")}</h2>
					<p>{t("setupBody")}</p>
					{host.context.user?.role === "admin" ? (
						<button type="button" className="cg-button cg-button--primary" onClick={() => host.navigate(`/admin/plugins/${PLUGIN_ID}`)}>
							{t("openSettings")}
						</button>
					) : null}
				</section>
			) : null}

			{phase === "ready" && configured && collectionCount === 0 ? (
				<section className="cg-state">
					<h2>{t("noCollectionsTitle")}</h2>
					<p>{t("noCollectionsBody")}</p>
				</section>
			) : null}

			{configured ? (
				<>
					<div className="cg-stats">
						<div className="cg-stat cg-stat--missing">
							<span className="cg-stat__value">{incompleteCount}</span>
							<span className="cg-stat__label">{t("statIncomplete")}</span>
						</div>
						<div className="cg-stat cg-stat--missing">
							<span className="cg-stat__value">{missingTotal}</span>
							<span className="cg-stat__label">{t("statMissing")}</span>
						</div>
						<div className="cg-stat">
							<span className="cg-stat__value">
								{ownedTotal} / {partsTotal}
							</span>
							<span className="cg-stat__label">{t("statOwnedTotal")}</span>
						</div>
					</div>

					<div className="cg-toolbar">
						<label className="cg-checkbox">
							<input type="checkbox" checked={showComplete} onChange={(event) => setShowComplete(event.target.checked)} />
							{t("showComplete")}
						</label>
						<div className="cg-search">
							<input
								type="search"
								className="cg-input"
								value={filter}
								placeholder={t("filterPlaceholder")}
								aria-label={t("filterPlaceholder")}
								onChange={(event) => setFilter(event.target.value)}
							/>
							{filter ? (
								<button
									type="button"
									className="cg-button cg-button--ghost cg-button--compact"
									aria-label={t("clearFilter")}
									onClick={() => setFilter("")}
								>
									×
								</button>
							) : null}
						</div>
						<span className="cg-toolbar__count">{t("filterCount", { count: visible.length, total: results.length })}</span>
					</div>

					{phase === "ready" && collectionCount > 0 && visible.length === 0 ? (
						<p className="cg-state cg-state--small">{t("noMatches")}</p>
					) : null}

					<div className="cg-cards">
						{visible.map((entry) => (
							<CollectionCard
								key={entry.collection.tmdbId}
								result={entry}
								expanded={expanded[entry.collection.tmdbId] !== false}
								translator={t}
								onToggle={toggleCard}
								onRetry={retryCard}
							/>
						))}
					</div>
				</>
			) : null}

			<footer className="cg-footer">{t("footer")}</footer>
		</div>
	);
}
