// specs/external-editor.md: command resolution and a round trip with fake editor scripts. No GUI
// application is ever started. Run: pnpm exec tsx --test packages/services/test/externalEditor.test.ts
import assert from "node:assert/strict";
import { chmod, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import {
  EXTERNAL_EDITOR_NO_EDITOR_HINT,
  EXTERNAL_EDITOR_TERMINAL_EDITOR_HINT,
  isTerminalOnlyEditor,
  resolveExternalEditorCommand,
  splitEditorCommand,
  type ExternalEditorCommand,
} from "@orvlet/shared";
import { runExternalEditorSession } from "../src/system/externalEditorSession.js";

let scratch = "";
let tempRoot = "";

async function fakeEditor(name: string, body: string): Promise<string> {
  const path = join(scratch, name);
  await writeFile(path, `#!${process.execPath}\n${body}\n`);
  await chmod(path, 0o755);
  return path;
}

function editor(command: string, args: string[] = []): ExternalEditorCommand {
  return { command, args, label: "Fake", source: "VISUAL" };
}

before(async () => {
  scratch = await mkdtemp(join(tmpdir(), "orvlet-editor-test-"));
  tempRoot = await mkdtemp(join(tmpdir(), "orvlet-editor-tmp-"));
});

after(async () => {
  await rm(scratch, { recursive: true, force: true });
  await rm(tempRoot, { recursive: true, force: true });
});

test("word splitting", () => {
  assert.deepEqual(splitEditorCommand("code --wait"), ["code", "--wait"]);
  assert.deepEqual(splitEditorCommand(`"/Applications/My Editor/bin/ed it" -w`), ["/Applications/My Editor/bin/ed it", "-w"]);
  assert.deepEqual(splitEditorCommand("subl\\ text -n 'a b'"), ["subl text", "-n", "a b"]);
  assert.deepEqual(splitEditorCommand(`x "a\\"b"`), ["x", 'a"b']);
  assert.equal(splitEditorCommand(`code "--wait`), null);
  assert.deepEqual(splitEditorCommand("  "), []);
});

test("terminal editors are recognised", () => {
  assert.ok(isTerminalOnlyEditor(["vim"]));
  assert.ok(isTerminalOnlyEditor(["/usr/local/bin/nvim", "-f"]));
  assert.ok(isTerminalOnlyEditor(["nano"]));
  assert.ok(isTerminalOnlyEditor(["emacs", "-nw"]));
  assert.ok(isTerminalOnlyEditor(["emacsclient", "-t"]));
  assert.equal(isTerminalOnlyEditor(["emacsclient", "-c"]), false);
  assert.equal(isTerminalOnlyEditor(["code", "--wait"]), false);
});

test("resolution order and hints", () => {
  const visualFirst = resolveExternalEditorCommand({ env: { VISUAL: "code --wait", EDITOR: "subl -w" } });
  assert.ok(visualFirst.ok);
  assert.deepEqual(visualFirst.editor, { command: "code", args: ["--wait"], label: "code", source: "VISUAL" });

  const editorOnly = resolveExternalEditorCommand({ env: { EDITOR: "zed --wait" } });
  assert.ok(editorOnly.ok && editorOnly.editor.source === "EDITOR");

  const vimSkipped = resolveExternalEditorCommand({ env: { VISUAL: "vim", EDITOR: "subl -w" } });
  assert.ok(vimSkipped.ok && vimSkipped.editor.command === "subl");

  const preferred = resolveExternalEditorCommand({
    env: {},
    preferredEditorId: "vscode",
    resolvePreferredCommand: (id) => (id === "vscode" ? "/Applications/VS/bin/code" : null),
  });
  assert.ok(preferred.ok);
  assert.deepEqual(preferred.editor, {
    command: "/Applications/VS/bin/code",
    args: ["--wait"],
    label: "VS Code",
    source: "preferred",
  });

  const unsupportedPreferred = resolveExternalEditorCommand({
    env: {},
    preferredEditorId: "finder",
    resolvePreferredCommand: () => "/usr/bin/true",
  });
  assert.deepEqual(unsupportedPreferred, { ok: false, hint: EXTERNAL_EDITOR_NO_EDITOR_HINT });

  const notInstalled = resolveExternalEditorCommand({
    env: {},
    preferredEditorId: "cursor",
    resolvePreferredCommand: () => null,
  });
  assert.deepEqual(notInstalled, { ok: false, hint: EXTERNAL_EDITOR_NO_EDITOR_HINT });

  const onlyVim = resolveExternalEditorCommand({ env: { EDITOR: "vim" } });
  assert.deepEqual(onlyVim, { ok: false, hint: EXTERNAL_EDITOR_TERMINAL_EDITOR_HINT });
});

test("round trip: the editor rewrites the draft", async () => {
  const path = await fakeEditor(
    "rewrite.mjs",
    `const { readFileSync, writeFileSync } = await import("node:fs"); const file = process.argv.at(-1);
     writeFileSync(file, readFileSync(file, "utf8").toUpperCase() + " (edited)\\n");`,
  );
  let startedFile = "";
  const result = await runExternalEditorSession({
    editor: editor(path, ["--wait"]),
    text: "draft line",
    tempRoot,
    onStarted: ({ filePath }) => {
      startedFile = filePath;
    },
  });
  assert.deepEqual(result, { status: "edited", text: "DRAFT LINE (edited)", editorLabel: "Fake" });
  assert.match(startedFile, /orvlet-draft-.*draft\.md$/);
  assert.deepEqual(await readdir(tempRoot), [], "the private folder is removed");
});

test("round trip: unchanged, failing and oversized editors leave the draft alone", async () => {
  const keep = await fakeEditor("keep.mjs", "process.exit(0);");
  assert.deepEqual(await runExternalEditorSession({ editor: editor(keep), text: "same", tempRoot }), {
    status: "unchanged",
    editorLabel: "Fake",
  });

  const fail = await fakeEditor("fail.mjs", "process.exit(1);");
  const failed = await runExternalEditorSession({ editor: editor(fail), text: "x", tempRoot });
  assert.equal(failed.status, "failed");
  assert.match(failed.status === "failed" ? failed.message : "", /exited with status 1/);

  const huge = await fakeEditor(
    "huge.mjs",
    `const { writeFileSync } = await import("node:fs"); writeFileSync(process.argv.at(-1), "x".repeat(1024 * 1024 + 10));`,
  );
  const tooLarge = await runExternalEditorSession({ editor: editor(huge), text: "x", tempRoot });
  assert.equal(tooLarge.status, "failed");
  assert.match(tooLarge.status === "failed" ? tooLarge.message : "", /larger than 1 MB/);

  const missing = await runExternalEditorSession({ editor: editor(join(scratch, "no-such-editor")), text: "x", tempRoot });
  assert.equal(missing.status, "failed");
  assert.match(missing.status === "failed" ? missing.message : "", /Could not start/);

  const slow = await fakeEditor("slow.mjs", "setTimeout(() => {}, 5000);");
  const timedOut = await runExternalEditorSession({ editor: editor(slow), text: "x", tempRoot, timeoutMs: 200 });
  assert.equal(timedOut.status, "failed");
  assert.deepEqual(await readdir(tempRoot), []);
});
