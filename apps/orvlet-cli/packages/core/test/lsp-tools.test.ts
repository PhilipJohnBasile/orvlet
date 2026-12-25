// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/lsp-tools.test.ts
// Tool entries and the Edit/Write post-edit decorator from specs/lsp.md, against a fake LspToolPort.
import assert from "node:assert/strict";
import test from "node:test";
import {
  LspToolOutputSchema,
  type LspDiagnosticItem,
  type LspDiagnosticsReport,
  type LspResult,
  type LspToolPort,
} from "@orvlet/contracts";
import { createLspToolEntries } from "../src/tool/handlers/lsp.ts";
import { withLspPostEditDiagnostics } from "../src/tool/handlers/lsp-post-edit.ts";
import { registerBuiltInTools } from "../src/tool/handlers/index.ts";
import type { ToolEntry, ToolExecutionContext } from "../src/tool/types.ts";

const ROOT = "/workspace/project";

function context(): ToolExecutionContext {
  return {
    toolCallId: "call_1",
    traceId: "trace_1",
    abortSignal: new AbortController().signal,
    workingDirectory: ROOT,
    workspaceRoot: ROOT,
    sessionId: "session_1",
  } as unknown as ToolExecutionContext;
}

function diagnostic(severity: LspDiagnosticItem["severity"], line: number, message: string): LspDiagnosticItem {
  return { path: `${ROOT}/src/a.ts`, line, character: 3, endLine: line, endCharacter: 9, severity, message, source: "ts", code: "2322" };
}

function fakePort(overrides: Partial<LspToolPort> = {}): LspToolPort & { calls: string[] } {
  const calls: string[] = [];
  const noServer = async () => ({ status: "no_server" as const, message: "No language server for .rs files. Install rust-analyzer" });
  return {
    calls,
    serverForFile: async (request) => {
      calls.push(`serverForFile ${request.filePath}`);
      return request.filePath.endsWith(".ts") ? "typescript-language-server" : undefined;
    },
    postEditDiagnosticsEnabled: async () => true,
    fileDiagnostics: async (request) => {
      calls.push(`fileDiagnostics ${request.filePath}`);
      return {
        status: "ok",
        server: "typescript-language-server",
        value: { items: [diagnostic("warning", 9, "unused"), diagnostic("error", 4, "Type 'string' is not assignable to type 'number'.")], complete: true },
      };
    },
    workspaceDiagnostics: noServer,
    definition: noServer,
    references: noServer,
    hover: noServer,
    documentSymbols: noServer,
    workspaceSymbols: noServer,
    rename: async () => ({
      status: "ok",
      server: "fake",
      value: {
        proposals: [{ path: `${ROOT}/src/a.ts`, oldString: "const count = 1;", newString: "const total = 1;" }],
        fileCount: 1,
        editCount: 1,
        skipped: ["file rename file:///x → file:///y (Orvlet does not perform file operations)"],
      },
    }),
    ...overrides,
  };
}

function entry(entries: ToolEntry[], name: string): ToolEntry {
  const found = entries.find((candidate) => candidate.metadata.name === name);
  assert.ok(found, name);
  return found;
}

test("registers seven read-only, low-risk tools that need no approval", () => {
  const entries = createLspToolEntries(fakePort());
  assert.deepEqual(
    entries.map((candidate) => candidate.metadata.name).sort(),
    ["lsp_code_actions", "lsp_definition", "lsp_diagnostics", "lsp_hover", "lsp_references", "lsp_rename", "lsp_symbols"],
  );
  for (const candidate of entries) {
    assert.equal(candidate.metadata.readOnly, true);
    assert.equal(candidate.metadata.sideEffectScope, "none");
    assert.equal(candidate.permission.needsApproval, false);
    assert.equal(candidate.permission.riskLevel, "low");
  }
});

test("lsp_diagnostics lists errors first with workspace-relative paths", async () => {
  const tool = entry(createLspToolEntries(fakePort()), "lsp_diagnostics");
  const output = (await tool.handler({ file_path: "src/a.ts" }, context())) as { text: string; status: string };
  LspToolOutputSchema.parse(output);
  assert.equal(output.status, "ok");
  assert.equal(
    output.text,
    [
      "typescript-language-server: 1 error, 1 warning in src/a.ts",
      "src/a.ts:4:3 error [ts 2322] Type 'string' is not assignable to type 'number'.",
      "src/a.ts:9:3 warning [ts 2322] unused",
    ].join("\n"),
  );
  const errorsOnly = (await tool.handler({ file_path: "src/a.ts", min_severity: "error" }, context())) as { itemCount: number };
  assert.equal(errorsOnly.itemCount, 1);
});

test("a missing server is a successful result that says what to install", async () => {
  const tool = entry(createLspToolEntries(fakePort()), "lsp_hover");
  const output = (await tool.handler({ file_path: "main.rs", line: 1, symbol: "main" }, context())) as { status: string; text: string };
  LspToolOutputSchema.parse(output);
  assert.equal(output.status, "no_server");
  assert.match(output.text, /Install rust-analyzer/u);
  assert.equal(tool.formatModelContent?.(output), output.text);
});

test("position tools require a character or a symbol", () => {
  const tool = entry(createLspToolEntries(fakePort()), "lsp_definition");
  assert.deepEqual(tool.validateInput?.({ file_path: "a.ts", line: 1 }, {}), {
    result: false,
    errorCode: 1,
    message: "Missing position. Give a 1-based `line` and either the `symbol` text on that line (preferred) or a 1-based `character`.",
  });
  assert.deepEqual(tool.validateInput?.({ file_path: "a.ts", line: 1, symbol: "x" }, {}), { result: true });
});

test("lsp_rename returns Edit calls and writes nothing", async () => {
  const tool = entry(createLspToolEntries(fakePort()), "lsp_rename");
  const output = (await tool.handler({ file_path: "src/a.ts", line: 1, symbol: "count", new_name: "total" }, context())) as {
    text: string;
    edits: unknown[];
  };
  LspToolOutputSchema.parse(output);
  assert.deepEqual(output.edits, [{ file_path: "src/a.ts", old_string: "const count = 1;", new_string: "const total = 1;" }]);
  assert.match(output.text, /Nothing has been written/u);
  assert.match(output.text, /\{"file_path":"src\/a.ts","old_string":"const count = 1;","new_string":"const total = 1;"\}/u);
  assert.match(output.text, /Not converted to Edit calls:\n- file rename/u);
});

test("lsp_code_actions lists actions, and with apply returns one as Edit calls without writing", async () => {
  const requests: unknown[] = [];
  const port = fakePort({
    codeActions: async (request) => {
      requests.push(request);
      return {
        status: "ok",
        server: "fake",
        value: {
          actions: [
            { index: 1, title: "Add import from \"./lib\"", kind: "quickfix", preferred: true, hasEdit: true, commandOnly: false },
            { index: 2, title: "Organize imports", kind: "source.organizeImports", preferred: false, hasEdit: false, commandOnly: true },
          ],
          ...(request.apply
            ? {
                applied: {
                  index: 1,
                  title: "Add import from \"./lib\"",
                  plan: { proposals: [{ path: `${ROOT}/src/a.ts`, oldString: "use(x);", newString: "import { x } from \"./lib\";\nuse(x);" }], fileCount: 1, editCount: 1, skipped: [] },
                },
              }
            : {}),
        },
      };
    },
  });
  const tool = entry(createLspToolEntries(port), "lsp_code_actions");
  const listed = (await tool.handler({ file_path: "src/a.ts", line: 3, symbol: "x", kind: "quickfix" }, context())) as { text: string; edits?: unknown[] };
  LspToolOutputSchema.parse(listed);
  assert.match(listed.text, /^2 code action\(s\):\n1\. Add import from "\.\/lib" \(quickfix, preferred\)\n2\. Organize imports \(source\.organizeImports, server command, cannot be returned as edits\)/u);
  assert.equal(listed.edits, undefined);
  const applied = (await tool.handler({ file_path: "src/a.ts", line: 3, symbol: "x", apply: 1 }, context())) as { text: string; edits: unknown[] };
  assert.deepEqual(applied.edits, [{ file_path: "src/a.ts", old_string: "use(x);", new_string: 'import { x } from "./lib";\nuse(x);' }]);
  assert.match(applied.text, /Nothing has been written/u);
  assert.deepEqual(requests[0], { workspace: { workspaceRoot: ROOT }, filePath: `${ROOT}/src/a.ts`, line: 3, symbol: "x", kind: "quickfix" });
  const withoutPort = entry(createLspToolEntries(fakePort()), "lsp_code_actions");
  const unsupported = (await withoutPort.handler({ file_path: "src/a.ts", line: 1, character: 1 }, context())) as { status: string };
  assert.equal(unsupported.status, "unsupported");
});

function fakeEditEntry(filePath: string): ToolEntry {
  return {
    metadata: { name: "Edit" },
    handler: async () => ({ filePath }),
    formatModelContent: () => "The file was updated.",
  } as unknown as ToolEntry;
}

test("post-edit diagnostics append a bounded summary to the model text only", async () => {
  const port = fakePort();
  const wrapped = withLspPostEditDiagnostics(fakeEditEntry(`${ROOT}/src/a.ts`), port);
  const output = await wrapped.handler({}, context());
  assert.deepEqual(output, { filePath: `${ROOT}/src/a.ts` }, "the output object is unchanged");
  assert.equal(
    wrapped.formatModelContent?.(output),
    [
      "The file was updated.",
      "",
      "LSP diagnostics (typescript-language-server): 1 error, 1 warning",
      "- src/a.ts:4:3 error [ts 2322] Type 'string' is not assignable to type 'number'.",
      "- src/a.ts:9:3 warning [ts 2322] unused",
    ].join("\n"),
  );
});

test("post-edit diagnostics add nothing and start nothing without a server", async () => {
  const port = fakePort();
  const wrapped = withLspPostEditDiagnostics(fakeEditEntry(`${ROOT}/notes.md`), port);
  const started = Date.now();
  const output = await wrapped.handler({}, context());
  assert.ok(Date.now() - started < 50);
  assert.equal(wrapped.formatModelContent?.(output), "The file was updated.");
  assert.deepEqual(port.calls, [`serverForFile ${ROOT}/notes.md`]);
});

test("post-edit diagnostics give up at the time budget", async () => {
  const never = new Promise<LspResult<LspDiagnosticsReport>>(() => undefined);
  const port = fakePort({ fileDiagnostics: () => never });
  const wrapped = withLspPostEditDiagnostics(fakeEditEntry(`${ROOT}/src/a.ts`), port, 100);
  const started = Date.now();
  const output = await wrapped.handler({}, context());
  assert.ok(Date.now() - started < 1000);
  assert.equal(wrapped.formatModelContent?.(output), "The file was updated.");
});

test("registerBuiltInTools adds the LSP tools and wraps Edit and Write only with a port", () => {
  const withPort = new Map<string, ToolEntry>();
  registerBuiltInTools({ register: (tool) => withPort.set(tool.metadata.name, tool) }, { lsp: fakePort() });
  assert.ok(withPort.has("lsp_diagnostics") && withPort.has("lsp_rename"));
  assert.notEqual(withPort.get("Edit")?.handler.name, "editHandler");

  const withoutPort = new Map<string, ToolEntry>();
  registerBuiltInTools({ register: (tool) => withoutPort.set(tool.metadata.name, tool) });
  assert.ok(!withoutPort.has("lsp_diagnostics"));
  assert.equal(withoutPort.get("Edit")?.handler.name, "editHandler");
});
