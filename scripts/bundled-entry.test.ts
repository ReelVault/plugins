import { describe, expect, test } from "bun:test";

import { bundledEntryPath } from "./bundled-entry";

describe("bundledEntryPath", () => {
	test("points at the bundle Bun emits at the staging root", () => {
		expect(bundledEntryPath("./index.ts")).toBe("./index.js");
		expect(bundledEntryPath("./index.tsx")).toBe("./index.js");
		expect(bundledEntryPath("index.ts")).toBe("./index.js");
		expect(bundledEntryPath("./src/index.ts")).toBe("./index.js");
		expect(bundledEntryPath("./src/my.plugin.ts")).toBe("./my.plugin.js");
		expect(bundledEntryPath("./index.js")).toBe("./index.js");
		// A Windows-written manifest may use backslash separators.
		expect(bundledEntryPath("./src\\index.ts")).toBe("./index.js");
		expect(bundledEntryPath(".\\src\\index.ts")).toBe("./index.js");
		expect(bundledEntryPath("./src\\nested/index.ts")).toBe("./index.js");
	});
});
