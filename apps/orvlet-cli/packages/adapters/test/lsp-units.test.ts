// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/lsp-*.test.ts
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { builtinLayer, mergeLspLayers, readPluginLspLayer } from "../src/lsp/config.ts";
import { LspMessageReader, encodeLspMessage } from "../src/lsp/jsonrpc.ts";
import { planFileEdits } from "../src/lsp/rename-plan.ts";

test("message reader handles split frames and rejects oversized messages", () => {
  const messages: unknown[] = [];
  const errors: Error[] = [];
  const reader = new LspMessageReader((message) => messages.push(message), (error) => errors.push(error), 1024);
  const frame = Buffer.concat([encodeLspMessage({ id: 1, result: "é" }), encodeLspMessage({ id: 2 })]);
  for (let index = 0; index < frame.length; index += 3) reader.push(frame.subarray(index, index + 3));
  assert.deepEqual(messages, [{ id: 1, result: "é" }, { id: 2 }]);

  reader.push(Buffer.from("Content-Length: 5000\r\n\r\n"));
  assert.equal(errors.length, 1);
  assert.match(errors[0]!.message, /exceeds the 1024-byte limit/u);
  reader.push(encodeLspMessage({ id: 3 }));
  assert.equal(messages.length, 2, "a broken stream is ignored afterwards");
});

test("rename planning widens duplicate lines until each old_string is unique", () => {
  const text = "a = x;\nb = 1;\na = x;\nc = 2;\n";
  const edits = [0, 2].map((line) => ({
    range: { start: { line, character: 4 }, end: { line, character: 5 } },
    newText: "y",
  }));
  const plan = planFileEdits("/f", text, edits);
  assert.ok("proposals" in plan);
  let current = text;
  for (const proposal of plan.proposals) {
    const first = current.indexOf(proposal.oldString);
    assert.equal(current.indexOf(proposal.oldString, first + 1), -1);
    current = current.slice(0, first) + proposal.newString + current.slice(first + proposal.oldString.length);
  }
  assert.equal(current, "a = y;\nb = 1;\na = y;\nc = 2;\n");
  assert.deepEqual(plan.proposals[0], { path: "/f", oldString: "a = x;\nb = 1;", newString: "a = y;\nb = 1;" });
});

test("rename planning keeps CRLF line endings and rejects overlapping edits", () => {
  const plan = planFileEdits("/f", "let v = 1;\r\nuse(v);\r\n", [
    { range: { start: { line: 0, character: 4 }, end: { line: 0, character: 5 } }, newText: "w" },
    { range: { start: { line: 1, character: 4 }, end: { line: 1, character: 5 } }, newText: "w" },
  ]);
  assert.deepEqual(plan, {
    proposals: [
      { path: "/f", oldString: "let v = 1;", newString: "let w = 1;" },
      { path: "/f", oldString: "use(v);", newString: "use(w);" },
    ],
  });
  const overlap = planFileEdits("/f", "abc", [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "" },
    { range: { start: { line: 0, character: 1 }, end: { line: 0, character: 3 } }, newText: "" },
  ]);
  assert.deepEqual(overlap, { error: "the server returned overlapping edits" });
});

test("configuration merges by precedence and restricts project entries", () => {
  const merged = mergeLspLayers([
    builtinLayer(new Map([["gopls", "/usr/bin/gopls"]])),
    {
      source: "plugin",
      origin: "plugin",
      servers: { "plugin:go-tools:go": { command: "/opt/go-ls", extensionToLanguage: { go: "go" } } },
    },
    { source: "user", origin: "user", servers: { clangd: { command: "/opt/clangd", args: ["--log=error"] }, broken: { args: [] } } },
    { source: "project", origin: "project", servers: { "rust-analyzer": { disabled: true } } },
  ]);
  assert.equal(merged.byExtension.get(".go")?.name, "plugin:go-tools:go", "plugins outrank built-ins");
  const clangd = merged.servers.find((spec) => spec.name === "clangd");
  assert.deepEqual([clangd?.command, clangd?.args, clangd?.source], ["/opt/clangd", ["--log=error"], "user"]);
  assert.equal(merged.byExtension.get(".cpp")?.name, "clangd", "user entries inherit built-in extensions");

  const userTouched = mergeLspLayers([
    builtinLayer(new Map([["gopls", "/usr/bin/gopls"]])),
    { source: "plugin", origin: "plugin", servers: { "plugin:g:go": { command: "/opt/go-ls", extensionToLanguage: { ".go": "go" } } } },
    { source: "user", origin: "user", servers: { gopls: { args: ["-rpc.trace"] } } },
  ]);
  assert.equal(userTouched.byExtension.get(".go")?.name, "gopls", "an entry the user configured outranks plugins");
  assert.equal(merged.byExtension.get(".ts"), undefined, "undetected built-ins are dropped silently");
  assert.deepEqual(merged.warnings, ["LSP server broken has no command"]);
});

test("plugin lspServers load from .lsp.json with plugin root expansion", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-lsp-plugin-"));
  try {
    await mkdir(join(root, ".claude-plugin"));
    const manifestPath = join(root, ".claude-plugin", "plugin.json");
    await writeFile(manifestPath, JSON.stringify({ name: "demo" }));
    await writeFile(
      join(root, ".lsp.json"),
      JSON.stringify({ demo: { command: "${CLAUDE_PLUGIN_ROOT}/bin/ls", extensionToLanguage: { ".dm": "demo" } } }),
    );
    const read = await readPluginLspLayer({ name: "demo", rootPath: root, manifestPath });
    assert.deepEqual(read.warnings, []);
    assert.equal(read.layer?.servers["plugin:demo:demo"]?.command, `${root}/bin/ls`);

    await writeFile(manifestPath, JSON.stringify({ name: "demo", lspServers: "../outside.json" }));
    const escaped = await readPluginLspLayer({ name: "demo", rootPath: root, manifestPath });
    assert.match(escaped.warnings[0] ?? "", /leaves the plugin directory/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
