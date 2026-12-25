// Production writer qualification; all command runners and output targets are injected.
// This suite never reads or changes the user's clipboard.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createNodeClipboardTextWriter } from "../src/clipboard-text.ts";

test("clipboard writer emits exact OSC52 UTF-8 bytes and sends text to the macOS runner", async () => {
  const output: string[] = [];
  const calls: string[] = [];
  const text = "fixture \u00e9\u001btext";
  await createNodeClipboardTextWriter({
    platform: "darwin",
    stdout: { write: (chunk) => { output.push(chunk); return true; } },
    runCommand: async (file, args, options) => {
      calls.push(file);
      assert.deepEqual(args, []);
      assert.equal(options.input, text);
      return { exitCode: 0 };
    },
  })(text);
  assert.deepEqual(calls, ["pbcopy"]);
  assert.deepEqual(output, [`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`]);
});

test("clipboard writer tries Linux runners in order until one succeeds", async () => {
  const calls: Array<[string, string[]]> = [];
  await createNodeClipboardTextWriter({
    platform: "linux",
    runCommand: async (file, args, options) => {
      calls.push([file, args]);
      assert.equal(options.input, "fixture");
      return { exitCode: file === "xsel" ? 0 : 1 };
    },
  })("fixture");
  assert.deepEqual(calls, [["wl-copy", []], ["xclip", ["-selection", "clipboard"]], ["xsel", ["--clipboard", "--input"]]]);
});

test("clipboard writer permits OSC52-only targets and rejects when no target accepts text", async () => {
  const output: string[] = [];
  await createNodeClipboardTextWriter({ platform: "win32", stdout: { write: (chunk) => { output.push(chunk); return true; } } })("fixture");
  assert.deepEqual(output, [`\x1b]52;c;${Buffer.from("fixture").toString("base64")}\x07`]);
  await assert.rejects(createNodeClipboardTextWriter({ platform: "win32" })("fixture"), /No text clipboard target/u);
  await assert.rejects(createNodeClipboardTextWriter({ platform: "linux", runCommand: async () => ({ exitCode: -1 }) })("fixture"), /No text clipboard target/u);
});

test("clipboard writer enforces UTF-8 byte bounds before side effects and ignores empty input", async () => {
  const write = createNodeClipboardTextWriter({
    platform: "darwin",
    maxBytes: 1,
    stdout: { write: () => { throw new Error("output must not run"); } },
    runCommand: async () => { throw new Error("native runner must not run"); },
  });
  await assert.rejects(write("\u00e9"), /exceeds 1 bytes/u);
  await write("");
});
