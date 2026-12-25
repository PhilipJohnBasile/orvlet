// Run with: pnpm exec tsx --test extensions/vscode/test/todoLenses.test.ts
// Row 1869 (specs/ide-companion.md, "TODO CodeLens"): a CodeLens above each TODO comment starts a task
// that asks the agent to address that TODO with the comment and the file as context.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { mcpBridgeParamsSchemas } from "@orvlet/shared/mcp-bridge";
import { IdeCompanion, type BridgeCaller, type CompanionUi } from "../src/companion.ts";
import type { EditorState } from "../src/editorContext.ts";
import { findTodoComments, todoLensAllowed, todoPrompt } from "../src/todoLenses.ts";

test("TODO inside line, block and doc comments is found; TODO in code or as part of a word is not", () => {
  const source = [
    "const a = 1; // TODO: handle empty input",
    'const label = "TODO is a word";',
    "# TODO(sam) rename this",
    "/* TODO block",
    " * still in the block TODO again",
    " */",
    "const TODOS = []; // TODOS are fine",
    "<!-- TODO: markup -->",
    "-- TODO sql",
    "const done = true; // todo lower case is not the marker",
    "function f() {} // TODO",
  ].join("\n");
  assert.deepEqual(
    findTodoComments(source).map((todo) => todo.line),
    [0, 2, 3, 4, 7, 8, 10],
  );
  assert.equal(findTodoComments(source)[0]!.text, "// TODO: handle empty input");
  assert.equal(findTodoComments(source)[1]!.text, "# TODO(sam) rename this");
});

test("a huge document or a very long comment is bounded", () => {
  assert.deepEqual(findTodoComments("// TODO\n".repeat(300)).length, 200);
  assert.equal(findTodoComments(`// TODO ${"x".repeat(1000)}`)[0]!.text.length, 400);
  assert.deepEqual(findTodoComments("a".repeat(2_000_001)), []);
});

test("the lens is only for ordinary files of a trusted workspace with the setting on", () => {
  const base = { scheme: "file", fsPath: "/p/src/a.ts", trusted: true, enabled: true };
  assert.equal(todoLensAllowed(base), true);
  assert.equal(todoLensAllowed({ ...base, trusted: false }), false);
  assert.equal(todoLensAllowed({ ...base, enabled: false }), false);
  assert.equal(todoLensAllowed({ ...base, scheme: "vscode-remote" }), false);
  assert.equal(todoLensAllowed({ ...base, fsPath: "/p/.env" }), false);
});

function harness() {
  const calls: Array<{ method: string; params: Record<string, unknown>; timeoutMs?: number }> = [];
  const errors: string[] = [];
  let mode: "ask" | "plan" | undefined = "ask";
  const bridge: BridgeCaller = {
    async call(method, params, timeoutMs) {
      assert.ok(mcpBridgeParamsSchemas[method].safeParse(params).success, `${method} params must satisfy the bridge schema`);
      calls.push({ method, params: params as Record<string, unknown>, ...(timeoutMs ? { timeoutMs } : {}) });
      if (method === "tasks.start") return { taskId: "task-new", workspace: "/p" } as never;
      return { delivered: true } as never;
    },
  };
  const ui: CompanionUi = {
    setStatus() {},
    pickTask: async () => undefined,
    askText: async () => undefined,
    pickMode: async () => mode,
    info: async () => false,
    error: (message) => errors.push(message),
    showDiff: async () => {},
  };
  const companion = new IdeCompanion({ bridge, ui, app: "VS Code", source: "source_1234567890", shareAutomatically: () => true });
  return { companion, calls, errors, setMode: (next: typeof mode) => (mode = next) };
}

const state = (path: string): EditorState => ({
  trusted: true,
  active: {
    scheme: "file",
    fsPath: `/p/${path}`,
    folder: { scheme: "file", fsPath: "/p" },
    selection: { startLine: 7, endLine: 7, text: "  // TODO: handle empty input\n" },
  },
  openTabs: [],
});

test("choosing the lens starts a task with the TODO comment and file as context, after Orvlet's confirmation", async () => {
  const h = harness();
  await h.companion.addressTodo(state("src/app.ts"));
  const start = h.calls.find((call) => call.method === "tasks.start")!;
  assert.equal(start.timeoutMs, 80_000, "waits for the confirmation sheet in Orvlet");
  assert.equal(start.params.workspace, "/p");
  assert.equal(start.params.mode, "ask");
  assert.equal(start.params.prompt, todoPrompt({ file: "src/app.ts", line: 7, text: "// TODO: handle empty input" }));
  assert.match(String(start.params.prompt), /Address this TODO in src\/app\.ts \(line 7\): \/\/ TODO: handle empty input/);
  const context = start.params.context as { activeFile: string; selection: { path: string; startLine: number; text: string } };
  assert.equal(context.activeFile, "src/app.ts");
  assert.deepEqual([context.selection.path, context.selection.startLine], ["src/app.ts", 7]);
  assert.match(context.selection.text, /TODO: handle empty input/);
  assert.deepEqual(h.errors, []);
});

test("cancelling the mode picker, an untrusted workspace or a secret file starts nothing", async () => {
  const cancelled = harness();
  cancelled.setMode(undefined);
  await cancelled.companion.addressTodo(state("src/app.ts"));
  assert.equal(cancelled.calls.some((call) => call.method === "tasks.start"), false);

  const untrusted = harness();
  await untrusted.companion.addressTodo({ ...state("src/app.ts"), trusted: false });
  assert.equal(untrusted.calls.length, 0);
  assert.match(untrusted.errors[0]!, /trusted workspaces/);

  const secret = harness();
  await secret.companion.addressTodo(state(".env"));
  assert.equal(secret.calls.some((call) => call.method === "tasks.start"), false);
  assert.match(secret.errors[0]!, /may contain secrets/);
});

test("the extension registers the lens provider, the command and the setting", () => {
  const extension = readFileSync(new URL("../src/extension.ts", import.meta.url), "utf8");
  assert.match(extension, /registerCodeLensProvider\(/);
  assert.match(extension, /registerCommand\("orvlet\.addressTodo"/);
  assert.match(extension, /title: "Ask Orvlet to address this TODO"/);
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.ok(manifest.contributes.commands.some((command: { command: string }) => command.command === "orvlet.addressTodo"));
  assert.equal(manifest.contributes.configuration.properties["orvlet.todoCodeLens"].default, true);
});
