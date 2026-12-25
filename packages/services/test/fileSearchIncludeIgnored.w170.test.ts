// Run with: pnpm exec tsx --test packages/services/test/fileSearchIncludeIgnored.w170.test.ts
// Lane w170 (specs/t3-community-requests.md): the "Show ignored files" mode includes ignore-matched
// source paths but keeps the VCS/dependency/cache exclusions and the secret-file guard.
import assert from "node:assert/strict";
import test from "node:test";
import { defaultWorkspaceFileSearchFilter } from "../src/file/workspaceFileMentionFilter.js";

const entry = (type: "file" | "directory", relativePath: string) => ({
  type,
  name: relativePath.split("/").at(-1),
  path: `/repo/${relativePath}`,
  relativePath,
});

test("includeIgnored reveals hidden and ignore-matched folders but keeps heavy and VCS folders out", () => {
  const filter = defaultWorkspaceFileSearchFilter;
  assert.deepEqual(
    filter.evaluate(entry("directory", ".config"), { ignoreRulesActive: true, includeIgnored: true }),
    { include: true, traverse: true },
  );
  assert.deepEqual(
    filter.evaluate(entry("directory", "dist"), { ignoreRulesActive: true, includeIgnored: true }),
    { include: true, traverse: true },
  );
  for (const name of [".git", ".hg", ".svn", ".jj", "node_modules", "coverage"]) {
    assert.deepEqual(
      filter.evaluate(entry("directory", name), { ignoreRulesActive: true, includeIgnored: true }),
      { include: false, traverse: false },
      name,
    );
  }
});

test("includeIgnored keeps the secret-file guard and binary skips", () => {
  const filter = defaultWorkspaceFileSearchFilter;
  for (const name of [".env", ".env.local", "lib.dylib", "bundle.exe"]) {
    assert.equal(
      filter.evaluate(entry("file", name), { ignoreRulesActive: true, includeIgnored: true }).include,
      false,
      name,
    );
  }
  assert.equal(
    filter.evaluate(entry("file", "dist/app.js"), { ignoreRulesActive: true, includeIgnored: true })
      .include,
    true,
  );
  assert.equal(
    filter.evaluate(entry("file", "debug.log"), { ignoreRulesActive: true, includeIgnored: true })
      .include,
    true,
  );
});
