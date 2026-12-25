// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/tui-external-editor.row1933.test.ts
// Row 1933 (specs/tui-v537-cli-refresh.md): the draft opens in $VISUAL / $EDITOR; an option adds the agent's
// last response as commented-out lines that are stripped when the editor returns.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import {
  buildEditorFile,
  createExternalEditor,
  EDITOR_RESPONSE_MARKER,
  resolveEditorCommand,
  splitEditorCommand,
  stripEditorComments,
} from "../src/tui-external-editor.ts";

const fakeEditor = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/fake-editor.mjs");
const cleanups: Array<() => Promise<void>> = [];
after(async () => {
  for (const cleanup of cleanups) await cleanup();
});
async function temp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-editor-test-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const editorEnv = (extra: Record<string, string>): NodeJS.ProcessEnv => ({
  ...extra,
  VISUAL: `"${process.execPath}" "${fakeEditor}"`,
});

test("the last response is added as # lines under a marker and stripped again", () => {
  const file = buildEditorFile("my draft", "Line one\n\nLine three");
  assert.equal(file, `my draft\n\n${EDITOR_RESPONSE_MARKER}\n# Line one\n#\n# Line three\n`);
  assert.equal(stripEditorComments(file), "my draft");
  assert.equal(buildEditorFile("my draft"), "my draft\n", "no option, no block");
  assert.equal(buildEditorFile("my draft", "   "), "my draft\n");
});

test("only the generated block is stripped; the user's own # lines and edits around it stay", () => {
  const edited = `# A heading I wrote\nbody text\n\n${EDITOR_RESPONSE_MARKER}\n# agent said this\n#\n# and this\nstill my line\n`;
  assert.equal(stripEditorComments(edited), "# A heading I wrote\nbody text\n\nstill my line");
  const noMarker = "# keep me\nplain # not a comment\n";
  assert.equal(stripEditorComments(noMarker), "# keep me\nplain # not a comment");
});

test("editor commands split into words with quotes and never use a shell", () => {
  assert.deepEqual(splitEditorCommand('code --wait'), ["code", "--wait"]);
  assert.deepEqual(splitEditorCommand(`"/Applications/My Editor/ed" -w '--flag=a b'`), ["/Applications/My Editor/ed", "-w", "--flag=a b"]);
  assert.deepEqual(resolveEditorCommand({ VISUAL: "nano", EDITOR: "vi" }), ["nano"]);
  assert.deepEqual(resolveEditorCommand({ EDITOR: "ed -p" }), ["ed", "-p"]);
  assert.deepEqual(resolveEditorCommand({}), ["vi"]);
  assert.deepEqual(resolveEditorCommand({ VISUAL: "  ", EDITOR: "pico" }), ["pico"]);
});

test("a real editor process edits the draft; the response context is shown to it but not returned", async () => {
  const dir = await temp();
  const record = join(dir, "initial.txt");
  const edit = createExternalEditor({
    env: editorEnv({ FAKE_EDITOR_RECORD: record, FAKE_EDITOR_APPEND: "added by the editor\n" }),
    stdio: "ignore",
    tempRoot: dir,
  });
  const result = await edit({ text: "write the tests", lastResponse: "I changed two files.\nRun the suite." });
  assert.deepEqual(result, { status: "edited", text: "write the tests\n\nadded by the editor" });
  const seen = await readFile(record, "utf8");
  assert.match(seen, /^write the tests\n\n# Agent's last response/u);
  assert.match(seen, /# I changed two files\.\n# Run the suite\.\n/u);
  assert.deepEqual((await readdir(dir)).filter((entry) => entry.startsWith("orvlet-draft-")), [], "the private temp folder is removed");
});

test("without the option the editor sees only the draft, and saving unchanged reports unchanged", async () => {
  const dir = await temp();
  const record = join(dir, "initial.txt");
  const edit = createExternalEditor({
    env: editorEnv({ FAKE_EDITOR_RECORD: record, FAKE_EDITOR_REPLACE: "same text\n" }),
    stdio: "ignore",
    tempRoot: dir,
  });
  assert.deepEqual(await edit({ text: "same text" }), { status: "unchanged" });
  assert.equal(await readFile(record, "utf8"), "same text\n");
});

test("an editor that fails or cannot start leaves the draft alone and says why", async () => {
  const dir = await temp();
  const failing = createExternalEditor({ env: editorEnv({ FAKE_EDITOR_EXIT: "3" }), stdio: "ignore", tempRoot: dir });
  const failed = await failing({ text: "keep" });
  assert.equal(failed.status, "failed");
  assert.match(failed.status === "failed" ? failed.reason : "", /exited with code 3; the draft was kept/u);
  const missing = createExternalEditor({ env: { VISUAL: join(dir, "no-such-editor") }, stdio: "ignore", tempRoot: dir });
  const notStarted = await missing({ text: "keep" });
  assert.equal(notStarted.status, "failed");
  assert.match(notStarted.status === "failed" ? notStarted.reason : "", /Could not start the editor/u);
});
