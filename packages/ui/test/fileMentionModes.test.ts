import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildFileMentionMarkdown, parseMentionMarkdown } from "../src/mentions/mentionMarkdown.js";

describe("file mention markdown modes", () => {
  it("keeps the path link for path mode and uses a contents link otherwise", () => {
    assert.equal(buildFileMentionMarkdown("src/a.ts", "a.ts"), "[a.ts](./src/a.ts)");
    assert.equal(buildFileMentionMarkdown("src/a.ts", "a.ts", "file", "contents"), "[a.ts](file-contents://src%2Fa.ts)");
    assert.equal(buildFileMentionMarkdown("src", "src", "directory", "contents"), "[src](./src/)");
  });
  it("parses a contents link back as a file mention", () => {
    assert.ok(parseMentionMarkdown("see [a.ts](file-contents://src%2Fa.ts)").some((part) => JSON.stringify(part) === JSON.stringify({ type: "file", label: "a.ts" })));
  });
});
