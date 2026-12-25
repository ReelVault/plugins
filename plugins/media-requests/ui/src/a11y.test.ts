/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { ConfirmSheet } from "./components/confirm-sheet";
import { EmptyState } from "./components/feedback";
import { CarouselRow } from "./components/shelf";
import { getMessages } from "./messages";

const LABELLED_BY_PATTERN = /aria-labelledby="([^"]+)"/;
const DESCRIBED_BY_PATTERN = /aria-describedby="([^"]+)"/;

describe("media-requests accessibility", () => {
	test("the confirmation sheet describes its body and labels its dialog", () => {
		const html = renderToStaticMarkup(
			createElement(ConfirmSheet, {
				options: {
					title: "Delete this request?",
					body: "This removes the request from your list.",
					confirmLabel: "Delete",
					cancelLabel: "Cancel",
					danger: true,
				},
				onConfirm: () => undefined,
				onCancel: () => undefined,
			}),
		);

		expect(html).toContain('role="alertdialog"');
		expect(html).toContain('aria-modal="true"');
		const labelledBy = LABELLED_BY_PATTERN.exec(html)?.[1];
		expect(labelledBy).toBeTruthy();
		expect(html).toContain(`id="${labelledBy}"`);
		const describedBy = DESCRIBED_BY_PATTERN.exec(html)?.[1];
		expect(describedBy).toBeTruthy();
		expect(html).toContain(`id="${describedBy}"`);
		expect(html).toContain("This removes the request from your list.");
	});

	test("the confirmation sheet omits aria-describedby when there is no body", () => {
		const html = renderToStaticMarkup(
			createElement(ConfirmSheet, {
				options: { title: "Send request?", confirmLabel: "Send", cancelLabel: "Cancel" },
				onConfirm: () => undefined,
				onCancel: () => undefined,
			}),
		);

		expect(html).not.toContain("aria-describedby");
	});

	test("EmptyState renders an action button only when one is provided", () => {
		const plain = renderToStaticMarkup(createElement(EmptyState, { text: "No results" }));
		expect(plain).toContain("No results");
		expect(plain).not.toContain("<button");

		const messages = getMessages("en");
		const withAction = renderToStaticMarkup(
			createElement(EmptyState, {
				text: messages.noResults,
				action: { label: messages.clearSearch, onClick: () => undefined },
			}),
		);
		expect(withAction).toContain(messages.noResults);
		expect(withAction).toContain('<button type="button"');
		expect(withAction).toContain(messages.clearSearch);
	});

	test("carousel arrows have meaningful accessible names instead of raw arrow glyphs", () => {
		const messages = getMessages("en");
		const html = renderToStaticMarkup(createElement(CarouselRow, { messages }));

		expect(messages.scrollBack.length).toBeGreaterThan(1);
		expect(messages.scrollForward.length).toBeGreaterThan(1);
		expect(html).toContain(`aria-label="${messages.scrollBack}"`);
		expect(html).toContain(`aria-label="${messages.scrollForward}"`);
		expect(html).not.toContain('aria-label="←"');
		expect(html).not.toContain('aria-label="→"');
	});

	test("backdrop-filter declarations include the -webkit- fallback", async () => {
		const lines = (await Bun.file(new URL("./styles.css", import.meta.url)).text()).split("\n");
		const missingFallback = lines.filter(
			(line, index) =>
				line.trimStart().startsWith("backdrop-filter:") && !(lines[index - 1] ?? "").trimStart().startsWith("-webkit-backdrop-filter:"),
		);

		expect(missingFallback).toEqual([]);
	});
});
