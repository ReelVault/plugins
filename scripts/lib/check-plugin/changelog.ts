/**
 * Changelog heading parsing shared by the plugin checker and the catalog builder.
 *
 * A changelog declares its released version with a `# v<semver>` heading. It
 * may lead with `# Unreleased` for pending notes: the first versioned heading
 * below it is the released version the manifest must match, and the pending
 * notes stay in the file.
 */
const LINE_SPLIT_PATTERN = /\r?\n/;
const VERSION_HEADING_PATTERN = /^# v(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)$/;
const UNRELEASED_HEADING = "# Unreleased";
const HEADING_PREFIX = "# ";

export interface ChangelogHeading {
	/** Version from the first versioned heading, or undefined when none appears before another heading. */
	readonly version: string | undefined;
	/** First top-level heading that decided the result. */
	readonly heading: string;
	/** 1-based line of the deciding heading, or 1 when the file has no heading. */
	readonly line: number;
	/** True when the changelog opens with `# Unreleased`. */
	readonly pendingNotes: boolean;
}

export function parseChangelogHeading(text: string): ChangelogHeading {
	const lines = text.split(LINE_SPLIT_PATTERN);
	const first = (lines[0] ?? "").trim();
	if (first === UNRELEASED_HEADING) {
		for (let index = 1; index < lines.length; index += 1) {
			const heading = (lines[index] ?? "").trim();
			if (!heading.startsWith(HEADING_PREFIX)) continue;
			const version = VERSION_HEADING_PATTERN.exec(heading)?.[1];
			return { version, heading, line: index + 1, pendingNotes: true };
		}
		return { version: undefined, heading: first, line: 1, pendingNotes: true };
	}

	const version = VERSION_HEADING_PATTERN.exec(first)?.[1];
	return { version, heading: first, line: 1, pendingNotes: false };
}

export interface ChangelogVersionProblem {
	readonly line: number;
	readonly message: string;
}

export function changelogVersionProblem(text: string, expectedVersion: string): ChangelogVersionProblem | undefined {
	const parsed = parseChangelogHeading(text);
	if (parsed.version === expectedVersion) return undefined;
	const expected = `# v${expectedVersion}`;
	if (parsed.pendingNotes && parsed.version === undefined && parsed.heading === UNRELEASED_HEADING)
		return { line: parsed.line, message: `changelog.md must declare '${expected}' below '# Unreleased'` };
	const found = parsed.heading.length > 0 ? parsed.heading : "empty file";
	return { line: parsed.line, message: `changelog.md must declare '${expected}' (found '${found}')` };
}
