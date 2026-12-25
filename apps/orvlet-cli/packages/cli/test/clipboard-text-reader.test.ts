// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/clipboard-text-reader.test.ts
// specs/tui.md, "Transcript search, copy on select and paste": the right-click paste reader tries
// the platform's clipboard tools in order with argument arrays and limits.
import assert from "node:assert/strict";
import { test } from "node:test";
import { clipboardTextReadCommands, createNodeClipboardTextReader } from "../src/clipboard-text-reader.ts";

test("macOS reads pbpaste; Linux falls back from wl-paste to xclip to xsel", async () => {
  assert.deepEqual(clipboardTextReadCommands("darwin"), [{ file: "pbpaste", args: [] }]);
  const tried: string[] = [];
  const read = createNodeClipboardTextReader({
    platform: "linux",
    runCommand: async (file, args, options) => {
      tried.push([file, ...args].join(" "));
      assert.equal(options.maxBytes, 1024 * 1024);
      return file === "xclip" ? { exitCode: 0, stdout: Buffer.from("héllo") } : { exitCode: 1, stdout: Buffer.alloc(0) };
    },
  });
  assert.equal(await read(), "héllo");
  assert.deepEqual(tried, ["wl-paste --no-newline", "xclip -selection clipboard -o"]);
});

test("empty, oversized, missing tools and unsupported platforms", async () => {
  const empty = createNodeClipboardTextReader({ platform: "darwin", runCommand: async () => ({ exitCode: 0, stdout: Buffer.alloc(0) }) });
  assert.equal(await empty(), null);
  const large = createNodeClipboardTextReader({ platform: "darwin", runCommand: async () => ({ exitCode: -1, stdout: Buffer.alloc(0), tooLarge: true }) });
  await assert.rejects(large(), /exceeds 1048576 bytes/u);
  const missing = createNodeClipboardTextReader({ platform: "linux", runCommand: async () => ({ exitCode: -1, stdout: Buffer.alloc(0) }) });
  await assert.rejects(missing(), /No clipboard tool could be read/u);
  await assert.rejects(createNodeClipboardTextReader({ platform: "win32" })(), /not supported/u);
});
