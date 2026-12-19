import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";

export interface ConfirmOptions {
	title: string;
	body?: string;
	confirmLabel: string;
	cancelLabel: string;
	/** Destructive actions focus "cancel" by default so a stray Enter does not delete. */
	danger?: boolean;
}

/**
 * Promise-based replacement for `window.confirm`: a bottom sheet on phones and a
 * centred card on larger screens. Render `dialog` once in the page tree; `ask`
 * resolves `true` only when the user confirms.
 */
export function useConfirm(): { ask: (options: ConfirmOptions) => Promise<boolean>; dialog: ReactNode } {
	const [options, setOptions] = useState<ConfirmOptions | null>(null);
	const resolver = useRef<((accepted: boolean) => void) | null>(null);

	const settle = useCallback((accepted: boolean): void => {
		resolver.current?.(accepted);
		resolver.current = null;
		setOptions(null);
	}, []);

	const ask = useCallback((next: ConfirmOptions): Promise<boolean> => {
		// A new question supersedes an unanswered one, which counts as a cancel.
		resolver.current?.(false);
		return new Promise<boolean>((resolve) => {
			resolver.current = resolve;
			setOptions(next);
		});
	}, []);

	const dialog = options ? <ConfirmSheet options={options} onConfirm={() => settle(true)} onCancel={() => settle(false)} /> : null;

	return { ask, dialog };
}

const FOCUSABLE_SELECTOR = [
	"a[href]",
	"button:not([disabled])",
	"input:not([disabled])",
	"select:not([disabled])",
	"textarea:not([disabled])",
	'[tabindex]:not([tabindex="-1"])',
].join(", ");

function focusableElements(panel: HTMLElement): HTMLElement[] {
	return [...panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter((element) => element.tabIndex >= 0);
}

export function ConfirmSheet({ options, onConfirm, onCancel }: { options: ConfirmOptions; onConfirm: () => void; onCancel: () => void }) {
	const confirmRef = useRef<HTMLButtonElement>(null);
	const cancelRef = useRef<HTMLButtonElement>(null);
	const panelRef = useRef<HTMLDivElement>(null);
	const titleId = useId();
	const bodyId = useId();

	// Focus once on open. Keyed on `danger` only: a parent re-render must not steal focus back.
	useEffect(() => {
		const previous = document.activeElement;
		(options.danger ? cancelRef.current : confirmRef.current)?.focus();
		return () => {
			if (previous instanceof HTMLElement) previous.focus();
		};
	}, [options.danger]);

	useEffect(() => {
		const onKey = (event: KeyboardEvent): void => {
			if (event.key === "Escape") {
				event.preventDefault();
				onCancel();
				return;
			}
			if (event.key !== "Tab") return;
			const panel = panelRef.current;
			if (!panel) return;
			const focusable = focusableElements(panel);
			const first = focusable[0];
			const last = focusable.at(-1);
			if (first === undefined || last === undefined) {
				event.preventDefault();
				panel.focus();
				return;
			}
			const active = document.activeElement;
			const inside = active !== null && panel.contains(active);
			if (event.shiftKey) {
				if (!inside || active === first) {
					event.preventDefault();
					last.focus();
				}
				return;
			}
			if (!inside || active === last) {
				event.preventDefault();
				first.focus();
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onCancel]);

	return (
		<div className="rv-sheet">
			{/* Backdrop is its own button, so clicks outside the panel cancel without a click handler on a div. */}
			<button type="button" className="rv-sheet__scrim" tabIndex={-1} aria-label={options.cancelLabel} onClick={onCancel} />
			<div
				ref={panelRef}
				className="rv-sheet__panel"
				role="alertdialog"
				aria-modal="true"
				aria-labelledby={titleId}
				aria-describedby={options.body ? bodyId : undefined}
				tabIndex={-1}
			>
				<h2 id={titleId} className="rv-sheet__title">
					{options.title}
				</h2>
				{options.body ? (
					<p id={bodyId} className="rv-sheet__body">
						{options.body}
					</p>
				) : null}
				<div className="rv-sheet__actions">
					<button ref={cancelRef} type="button" className="rv-button rv-button--outline" onClick={onCancel}>
						{options.cancelLabel}
					</button>
					<button
						ref={confirmRef}
						type="button"
						className={options.danger ? "rv-button rv-button--danger" : "rv-button rv-button--primary"}
						onClick={onConfirm}
					>
						{options.confirmLabel}
					</button>
				</div>
			</div>
		</div>
	);
}
