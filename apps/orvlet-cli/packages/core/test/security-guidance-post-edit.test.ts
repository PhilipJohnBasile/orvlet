// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/security-guidance-post-edit.test.ts
// specs/live-security-guidance.md (row 1776): the Edit/Write wrapper warns about vulnerability patterns in
// the lines an edit added and never blocks the edit. Real file system, the real Edit and Write tools and
// the real settings-file port; only the formatter lookup is faked.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { FormatterPort } from "@orvlet/contracts";
import { createFormatterPort } from "../../adapters/src/format/index.ts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { applyPatchToolEntry } from "../src/tool/handlers/apply-patch.ts";
import { editToolEntry } from "../src/tool/handlers/edit.ts";
import { readToolEntry } from "../src/tool/handlers/read.ts";
import { addedLineNumbers, withSecurityGuidanceAfterEdit } from "../src/tool/handlers/security-guidance-post-edit.ts";
import { writeToolEntry } from "../src/tool/handlers/write.ts";
import type { ReadFileStateMap, ToolExecutionContext } from "../src/tool/types.ts";

const EVAL_LINE = "export const run = (input: string) => eval(input);";
// Assembled at run time so this file holds no scannable secret.
const TOKEN = `ghp_${"a1B2c3D4e5F6g7H8i9J0k1L2"}`;

async function project(guidance: boolean | "throws") {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-guidance-")));
  const home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-guidance-home-")));
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  const settingsPath = join(home, ".orvlet", "cli", "auto-format.json");
  if (guidance === true) await writeFile(settingsPath, JSON.stringify({ version: 1, projects: { [root]: { securityGuidance: true } } }));
  const real = createFormatterPort({ settingsPath });
  const port: FormatterPort =
    guidance === "throws"
      ? { ...real, securityGuidanceEnabled: async () => { throw new Error("settings unavailable"); } }
      : { ...real, resolveFormatter: async () => undefined };
  const readFileState: ReadFileStateMap = new Map();
  const context: ToolExecutionContext = {
    toolCallId: "call",
    traceId: "trace" as never,
    abortSignal: new AbortController().signal,
    fileSystemPort: new NodeFileSystemAdapter(),
    readFileState,
    workingDirectory: root,
    workspaceRoot: root,
    sessionId: "session" as never,
  };
  const edit = withSecurityGuidanceAfterEdit(editToolEntry, port);
  const write = withSecurityGuidanceAfterEdit(writeToolEntry, port);
  const read = async (file: string) => readToolEntry.handler({ file_path: file }, context);
  return {
    root,
    context,
    edit,
    write,
    read,
    cleanup: async () => {
      await rm(root, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    },
  };
}

const text = (entry: { formatModelContent?: (output: unknown) => unknown }, output: unknown) => String(entry.formatModelContent!(output));

test("added line numbers are a multiset difference, so a moved line is not added", () => {
  assert.deepEqual([...addedLineNumbers("a\nb\nc", "a\nx\nb\nc")], [2]);
  assert.deepEqual([...addedLineNumbers("a\nb", "b\na")], []);
  assert.deepEqual([...addedLineNumbers("a", "a\na")], [2], "a repeated line counts");
  assert.deepEqual([...addedLineNumbers(null, "a\nb")], [1, 2]);
});

test("an edit that adds a vulnerable line gets a warning in the result and the edit is kept", async () => {
  const p = await project(true);
  try {
    const file = join(p.root, "a.ts");
    await writeFile(file, "export const a = 1;\n");
    await p.read(file);
    const output = (await p.edit.handler({ file_path: file, old_string: "export const a = 1;", new_string: `export const a = 1;\n${EVAL_LINE}` }, p.context)) as { result?: boolean };
    assert.notEqual(output.result, false, "the edit succeeded");
    assert.match(await readFile(file, "utf8"), /eval\(input\)/u, "and was kept");
    const content = text(p.edit, output);
    assert.match(content, /Security guidance: 1 possible issue in the lines you just added \(heuristic leads, not proof; the edit was kept\)\./u);
    assert.match(content, /a\.ts:2 \[high\] code\.js-eval - eval or new Function/u);
  } finally {
    await p.cleanup();
  }
});

test("a line that was already vulnerable is not warned about again; a harmless edit adds nothing", async () => {
  const p = await project(true);
  try {
    const file = join(p.root, "a.ts");
    await writeFile(file, `${EVAL_LINE}\nexport const a = 1;\n`);
    await p.read(file);
    const output = await p.edit.handler({ file_path: file, old_string: "export const a = 1;", new_string: "export const a = 2;" }, p.context);
    assert.doesNotMatch(text(p.edit, output), /Security guidance/u);
  } finally {
    await p.cleanup();
  }
});

test("with the setting off, or when the check fails, the result is exactly the edit's own", async () => {
  for (const guidance of [false, "throws"] as const) {
    const p = await project(guidance);
    try {
      const file = join(p.root, "a.ts");
      await writeFile(file, "export const a = 1;\n");
      await p.read(file);
      const output = await p.edit.handler({ file_path: file, old_string: "export const a = 1;", new_string: EVAL_LINE }, p.context);
      assert.equal(text(p.edit, output), text(editToolEntry, output));
      assert.match(await readFile(file, "utf8"), /eval\(/u);
    } finally {
      await p.cleanup();
    }
  }
});

test("a new file is checked line by line; secrets are redacted; ignore comments, the cap of 10 and SECURITY.md apply", async () => {
  const p = await project(true);
  try {
    const file = join(p.root, "n.ts");
    const lines = [`const token = "${TOKEN}";`, ...Array.from({ length: 11 }, (_v, index) => `export const f${index} = (x: string) => eval(x);`), `${EVAL_LINE} // security-scan: ignore`];
    const output = await p.write.handler({ file_path: file, content: `${lines.join("\n")}\n` }, p.context);
    const content = text(p.write, output);
    assert.match(content, /Security guidance: 12 possible issues/u);
    assert.equal(content.split("\n").filter((line) => /^n\.ts:\d+ \[/u.test(line)).length, 10, "at most 10 are listed");
    assert.match(content, /2 more not shown\./u);
    assert.doesNotMatch(content, /ghp_|a1B2c3/u, "secret values never reach the result");
    assert.match(content, /n\.ts:1 \[high\] secret\.github-token/u);
    assert.doesNotMatch(content, /n\.ts:13 /u, "the ignored line is not reported");

    // A SECURITY.md in the folder ignores the rule for this file's scope.
    await mkdir(join(p.root, "legacy"));
    await writeFile(join(p.root, "legacy", "SECURITY.md"), "- orvlet-scan: ignore-rule code.js-eval\n");
    const scoped = await p.write.handler({ file_path: join(p.root, "legacy", "x.ts"), content: `${EVAL_LINE}\n` }, p.context);
    assert.doesNotMatch(text(p.write, scoped), /Security guidance/u);
    const unscoped = await p.write.handler({ file_path: join(p.root, "other.ts"), content: `${EVAL_LINE}\n` }, p.context);
    assert.match(text(p.write, unscoped), /Security guidance: 1 possible issue/u);
    // Secret files are never read back by the check.
    const env = await p.write.handler({ file_path: join(p.root, ".env"), content: `API_TOKEN=${TOKEN}\n` }, p.context);
    assert.doesNotMatch(text(p.write, env), /Security guidance/u);
  } finally {
    await p.cleanup();
  }
});

test("a multi-file patch is checked file by file, and only the lines it added", async () => {
  const p = await project(true);
  try {
    const old = join(p.root, "old.ts");
    await writeFile(old, `${EVAL_LINE}\nexport const a = 1;\n`);
    await p.read(old);
    const text = [
      "*** Begin Patch",
      "*** Update File: old.ts",
      "@@",
      " export const a = 1;",
      "+export const b = 2;",
      "*** Add File: fresh.ts",
      `+${EVAL_LINE}`,
      "*** End Patch",
    ].join("\n");
    const home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-guidance-patch-home-")));
    try {
      const settings = join(home, "auto-format.json");
      // Setting off: the patch result is exactly the patch tool's own.
      const off = withSecurityGuidanceAfterEdit(applyPatchToolEntry, createFormatterPort({ settingsPath: settings }));
      assert.equal(String(off.formatModelContent!({ files: [], structuredPatch: [], summary: "x", checkpointFiles: [] })), String(applyPatchToolEntry.formatModelContent!({ files: [], structuredPatch: [], summary: "x", checkpointFiles: [] })));
      await writeFile(settings, JSON.stringify({ version: 1, projects: { [p.root]: { securityGuidance: true } } }));
      const on = withSecurityGuidanceAfterEdit(applyPatchToolEntry, createFormatterPort({ settingsPath: settings }));
      const output = await on.handler({ patch_text: text }, p.context);
      assert.notEqual((output as { result?: boolean }).result, false, JSON.stringify(output));
      const content = String(on.formatModelContent!(output));
      assert.match(content, /Security guidance: 1 possible issue/u);
      assert.match(content, /fresh\.ts:1 \[high\] code\.js-eval/u, "the added file is checked");
      assert.doesNotMatch(content, /old\.ts:/u, "the eval line that was already in old.ts is not new");
      assert.match(await readFile(join(p.root, "fresh.ts"), "utf8"), /eval\(input\)/u, "and the patch was applied regardless");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  } finally {
    await p.cleanup();
  }
});
