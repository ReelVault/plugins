/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { SegmentVoteButtons } from "./markers";
import { getMessages } from "./messages";
import type { PublicSegment } from "./types";

function segment(overrides: Partial<PublicSegment> = {}): PublicSegment {
	return {
		id: "segment-1",
		mediaFileId: "file-1",
		type: "intro",
		startSeconds: 0,
		endSeconds: 30,
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		score: 1,
		status: "approved",
		isMine: false,
		userVote: 0,
		...overrides,
	};
}

describe("community markers vote accessibility", () => {
	test("vote buttons have accessible names and expose aria-pressed for the active vote", () => {
		const messages = getMessages("en");

		const upvoted = renderToStaticMarkup(
			createElement(SegmentVoteButtons, { segment: segment({ userVote: 1 }), messages, onVote: () => undefined }),
		);
		expect(upvoted).toContain(`aria-label="${messages.voteUp}"`);
		expect(upvoted).toContain(`aria-label="${messages.voteDown}"`);
		expect(upvoted).toContain('aria-pressed="true"');
		const upMatch = new RegExp(`aria-label="${messages.voteUp}"[^>]*aria-pressed="([^"]+)"`).exec(upvoted);
		expect(upMatch?.[1]).toBe("true");

		const downvoted = renderToStaticMarkup(
			createElement(SegmentVoteButtons, { segment: segment({ userVote: -1 }), messages, onVote: () => undefined }),
		);
		const downMatch = new RegExp(`aria-label="${messages.voteDown}"[^>]*aria-pressed="([^"]+)"`).exec(downvoted);
		expect(downMatch?.[1]).toBe("true");
	});

	test("the current user's own segment disables both vote buttons", () => {
		const html = renderToStaticMarkup(
			createElement(SegmentVoteButtons, { segment: segment({ isMine: true }), messages: getMessages("en"), onVote: () => undefined }),
		);

		expect(html.match(/disabled=""/g)).toHaveLength(2);
	});
});
