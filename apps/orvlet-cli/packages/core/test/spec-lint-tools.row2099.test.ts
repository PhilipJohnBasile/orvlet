// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/spec-lint-tools.row2099.test.ts
// specs/spec-lint.md (row 2099) through the real tools and the real file-system adapter: SpecValidate fails
// on a missing frontmatter field and an unresolved [[link]], and SpecLinkRepair lists the inbound links of a
// spec that is about to be renamed without changing any file.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ToolExecutionContext } from "../src/tool/types.ts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { specLinkRepairToolEntry, specValidateToolEntry } from "../src/tool/handlers/spec-graph.ts";

const fileSystemPort = new NodeFileSystemAdapter();

async function withProject(files: Record<string, string>, run: (root: string) => Promise<void>): Promise<void> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-spec-lint-")));
  try {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(join(base, path, ".."), { recursive: true });
      await writeFile(join(base, path), content);
    }
    await run(base);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}
const context = (root: string) =>
  ({ toolCallId: "c", traceId: "t", abortSignal: new AbortController().signal, workingDirectory: root, workspaceRoot: root, sessionId: "s", fileSystemPort }) as unknown as ToolExecutionContext;

test("SpecValidate fails on an incomplete frontmatter block and an unresolved [[link]], and passes once fixed", async () => {
  await withProject(
    {
      "specs/a.md": "---\nid: a\ntype: spec\ntitle: A\n---\n\nSee [[ghost]] and [[b]].\n",
      "specs/b.md": "---\nid: b\ntype: spec\ntitle: B\nparent: a\n---\n\nB.\n",
      "specs/c.md": "---\nid: c\n---\n\n# C without a type\n",
    },
    async (root) => {
      const bad = (await specValidateToolEntry.handler({}, context(root))) as { valid: boolean; counts: { lint: number }; lint: Array<{ rule: string }> };
      assert.equal(bad.valid, false);
      assert.deepEqual(bad.lint.map((finding) => finding.rule).sort(), ["missing-frontmatter-field", "unresolved-wiki-link"]);
      const text = String(specValidateToolEntry.formatModelContent?.(bad));
      assert.match(text, /lint unresolved-wiki-link: specs\/a\.md: \[\[ghost\]\] matches no spec\. \(line 7\)/u);
      assert.match(text, /lint missing-frontmatter-field: specs\/c\.md has a frontmatter block but no type, title/u);
      await writeFile(join(root, "specs/a.md"), "---\nid: a\ntype: spec\ntitle: A\n---\n\nSee [[b]].\n");
      await writeFile(join(root, "specs/c.md"), "---\nid: c\ntype: spec\ntitle: C\n---\n\n# C\n");
      const good = (await specValidateToolEntry.handler({}, context(root))) as { valid: boolean; counts: { lint: number } };
      assert.equal(good.valid, true);
      assert.equal(good.counts.lint, 0);
    },
  );
});

test("SpecLinkRepair lists inbound frontmatter and [[id]] links with exact edits and writes nothing", async () => {
  const files = {
    "specs/a.md": "---\nid: a\ntype: spec\ntitle: A\n---\n\nA.\n",
    "specs/b.md": "---\nid: b\ntype: spec\ntitle: B\nparent: a\nreferences: [a]\n---\n\nB mentions [[a]].\n",
  };
  await withProject(files, async (root) => {
    const result = (await specLinkRepairToolEntry.handler({ id: "a", newId: "alpha" }, context(root))) as Record<string, any>;
    assert.equal(result.status, "success");
    assert.deepEqual(result.frontmatter.map((item: { path: string; kind: string }) => [item.path, item.kind]), [["specs/b.md", "parent"], ["specs/b.md", "references"]]);
    assert.deepEqual(result.wiki, [{ path: "specs/b.md", lines: [9] }]);
    const text = String(specLinkRepairToolEntry.formatModelContent?.(result));
    assert.match(text, /SpecEditFrontmatter \{"file_path":"specs\/b\.md","set":\{"parent":"alpha"\}\}/u);
    assert.match(text, /replace with \[\[alpha\]\] using Edit/u);
    assert.equal(await readFile(join(root, "specs/b.md"), "utf8"), files["specs/b.md"], "no file was changed");
    const unknown = (await specLinkRepairToolEntry.handler({ id: "nope", newId: "x" }, context(root))) as Record<string, any>;
    assert.equal(unknown.status, "failed");
    const taken = (await specLinkRepairToolEntry.handler({ id: "a", newId: "b" }, context(root))) as Record<string, any>;
    assert.match(taken.error, /already in use/u);
    assert.equal(specLinkRepairToolEntry.metadata.readOnly, true);
  });
});
