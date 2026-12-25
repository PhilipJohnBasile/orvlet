// Run with: pnpm exec tsx --test tests/next-edit-locations.test.ts
// What a save changed, for next-edit locations (specs/next-edit-suggestions.md, "What changed"), and
// the request's validation.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  changedDefinitionHints,
  codeMapNextEditRequestSchema,
  describeNextEditSymbols,
  NEXT_EDIT_MAX_REMOVED_NAMES,
} from "../packages/shared/src/codeMapNextEdits.js";

const SOURCE = "import x from 'y';\n\nexport function fetchUser(id) {\n  return id;\n}\n\nexport const limit = 10;\n";

describe("changedDefinitionHints", () => {
  it("a rename reports the old line and the old name", () => {
    assert.deepEqual(changedDefinitionHints(SOURCE, SOURCE.replace("fetchUser", "loadUser")), { changedLines: [3], removedNames: ["fetchUser"] });
  });
  it("a signature change reports the signature line and no removed name when every name stays", () => {
    assert.deepEqual(changedDefinitionHints(SOURCE, SOURCE.replace("fetchUser(id)", "fetchUser(id, options)")), { changedLines: [3], removedNames: [] });
  });
  it("an addition inside a body reports nothing; an unchanged text reports nothing", () => {
    assert.deepEqual(changedDefinitionHints(SOURCE, SOURCE.replace("  return id;\n", "  log(id);\n  return id;\n")), { changedLines: [], removedNames: [] });
    assert.deepEqual(changedDefinitionHints(SOURCE, SOURCE), { changedLines: [], removedNames: [] });
    assert.deepEqual(changedDefinitionHints(SOURCE, SOURCE.replaceAll("\n", "\r\n")), { changedLines: [], removedNames: [] });
  });
  it("short names are ignored and removed names are capped", () => {
    const many = Array.from({ length: 80 }, (_, index) => `name${index}`).join(" ");
    const hints = changedDefinitionHints(`${many}\nab cd\n`, "\n");
    assert.equal(hints.removedNames.length, NEXT_EDIT_MAX_REMOVED_NAMES);
    assert.ok(!hints.removedNames.includes("ab"));
    assert.deepEqual(hints.changedLines, [1, 2]);
  });
});

describe("the next-edit request", () => {
  const request = { workspace: { workspacePath: "/p" }, path: "/p/src/a.ts", changedLines: [3], removedNames: ["fetchUser"] };
  it("accepts identifiers and refuses other names, extra fields and too many lines", () => {
    assert.equal(codeMapNextEditRequestSchema.safeParse(request).success, true);
    assert.equal(codeMapNextEditRequestSchema.safeParse({ ...request, removedNames: ["a b"] }).success, false);
    assert.equal(codeMapNextEditRequestSchema.safeParse({ ...request, extra: true }).success, false);
    assert.equal(codeMapNextEditRequestSchema.safeParse({ ...request, changedLines: Array(2001).fill(1) }).success, false);
    assert.equal(codeMapNextEditRequestSchema.safeParse({ ...request, limit: 51 }).success, false);
  });
  it("describes the symbols for the status row", () => {
    assert.equal(describeNextEditSymbols(["fetchUser"]), "fetchUser");
    assert.equal(describeNextEditSymbols(["a1", "b2"]), "a1 and b2");
    assert.equal(describeNextEditSymbols(["a1", "b2", "c3", "d4"]), "a1, b2 and 2 more");
  });
});
