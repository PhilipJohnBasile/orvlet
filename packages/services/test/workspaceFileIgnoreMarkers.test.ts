import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  isWorkspaceFileSearchPathIgnored,
  loadWorkspaceFileSearchIgnoreRules,
  transformWorkspaceFileSearchIgnore,
  writeWorkspaceFileSearchIgnore,
} from "../src/file/workspaceFileIgnore.js";

const SYNC_MARKER =
  "# ===== ↑ Synchronized from the .gitignore above (only the section above is rewritten) =====";
const DEFAULTS_MARKER =
  "# ----- ↑ Orvlet built-in default exclusions (write custom rules below this line; they are never synchronized or reset) -----";

test("syncing .gitignore rewrites only the synchronized section", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-ignore-markers-"));
  try {
    await writeFile(join(dir, ".gitignore"), "node_modules/\n");
    await writeFile(
      join(dir, ".orvletignore"),
      [
        "stale-gitignore-rule/",
        SYNC_MARKER,
        "kept-default-rule/",
        DEFAULTS_MARKER,
        "kept-custom-rule/",
        "",
      ].join("\n"),
    );

    const { content } = await transformWorkspaceFileSearchIgnore(dir, "sync-gitignore");

    assert.ok(content.includes("node_modules/"), "the .gitignore section is refreshed");
    assert.ok(!content.includes("stale-gitignore-rule/"), "the stale .gitignore section is replaced");
    assert.ok(content.includes("kept-default-rule/"), "the default section is preserved");
    assert.ok(content.includes("kept-custom-rule/"), "the custom section is preserved");
    assert.ok(content.includes(SYNC_MARKER), "the marker is written back");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the file search never writes .orvletignore into a project; only Save does, and an existing file is kept", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-ignore-nowrite-"));
  try {
    await writeFile(join(root, ".gitignore"), "secret-build/\n");
    const rules = await loadWorkspaceFileSearchIgnoreRules(root);
    // The in-memory defaults apply: .gitignore rules and the built-in exclusions.
    assert.equal(isWorkspaceFileSearchPathIgnored(rules, "secret-build", "directory"), true);
    assert.equal(isWorkspaceFileSearchPathIgnored(rules, "node_modules", "directory"), true);
    assert.equal(isWorkspaceFileSearchPathIgnored(rules, "src/app.ts", "file"), false);
    assert.equal(await stat(join(root, ".orvletignore")).catch(() => null), null, "no file written");

    // Saving from Settings writes it; later loads read it unchanged.
    await writeWorkspaceFileSearchIgnore(root, "only-this/\n");
    const saved = await loadWorkspaceFileSearchIgnoreRules(root);
    assert.equal(isWorkspaceFileSearchPathIgnored(saved, "only-this", "directory"), true);
    assert.equal(isWorkspaceFileSearchPathIgnored(saved, "secret-build", "directory"), false);
    assert.equal(await readFile(join(root, ".orvletignore"), "utf8"), "only-this/\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
