// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/toolHygieneAndBash.row3314.test.ts
// Row #3314 (specs/tool-input-repair.md, specs/tool-approvals.md):
// UNPARSED_TOOL_INPUT tagging/refusal, nested + fuzzy + non-parameter input validation,
// Edit/Write failure hygiene, Bash timeout error status, foreground sleep guard, and
// safe read-only archive/inspection Bash allowlist rules.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  EditErrorCode,
  HookEventName,
  UNPARSED_TOOL_INPUT,
  UNPARSED_TOOL_INPUT_ERROR_LENGTH,
  UNPARSED_TOOL_INPUT_PREVIEW_LENGTH,
  createFileSystemError,
  markUnparsedToolInput,
  readUnparsedToolInput,
  type ExecutionPort,
  type ExecutionShellSelection,
  type FileSystemPort,
  type McpPort,
  type SessionId,
} from "@orvlet/contracts";
import { normalizeModelToolInput } from "../../adapters/src/model/tool-input-normalization.ts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { createInMemoryHookRunner } from "../src/hooks/index.ts";
import { registerMcpTools } from "../src/mcp/index.ts";
import { PermissionService } from "../src/permission/service.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { createErrorResult } from "../src/tool/executor/errors.ts";
import { validateInitialModelToolInput } from "../src/tool/executor/validation.ts";
import { bashToolEntry } from "../src/tool/handlers/bash.ts";
import { splitTopLevelBashCommands } from "../src/tool/handlers/bash-command-parser.ts";
import { formatBashModelContent, isBashOutputProviderError } from "../src/tool/handlers/bash-model-content.ts";
import {
  describeBlockedForegroundSleep,
  isBashProviderErrorStatus,
  isRuntimeReadOnlyBashCommand,
  validateBashForegroundSleep,
} from "../src/tool/handlers/bash-semantics.ts";
import { editHandler } from "../src/tool/handlers/edit.ts";
import { writeHandler, writeToolEntry } from "../src/tool/handlers/write.ts";
import {
  createInitialInputValidationModelContent,
  formatToolInputValidationError,
} from "../src/tool/input-validation-model-content.ts";
import { prepareInitialToolExecutionInput } from "../src/tool/input-normalization.ts";
import { validateJsonSchemaValue } from "../src/tool/json-schema.ts";
import { levenshteinDistance } from "../src/tool/levenshtein.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import type { ReadFileStateMap, ToolEntry, ToolExecutionContext, ToolHandlerFailure } from "../src/tool/types.ts";

// ---------------------------------------------------------------------------
// 1. UNPARSED_TOOL_INPUT contract, adapter producer, and executor refusal
// ---------------------------------------------------------------------------

test("UNPARSED_TOOL_INPUT stays invisible to JSON/Object.keys and preserves surrogate pairs in preview", () => {
  const marked = markUnparsedToolInput('{"path":"C:\\temp');
  assert.deepEqual(Object.keys(marked), []);
  assert.equal(JSON.stringify(marked), "{}");
  assert.equal(typeof (marked as Record<PropertyKey, unknown>)[UNPARSED_TOOL_INPUT], "object");
  assert.deepEqual(readUnparsedToolInput(marked), {
    preview: '{"path":"C:\\temp',
    length: 16,
  });
  assert.equal(readUnparsedToolInput({}), undefined);
  assert.equal(readUnparsedToolInput(null), undefined);

  // Place a surrogate pair (2 UTF-16 code units) straddling index 199..200 so slicing drops the high surrogate.
  const emoji = "\uD83D\uDE80";
  const raw = `${"a".repeat(UNPARSED_TOOL_INPUT_PREVIEW_LENGTH - 1)}${emoji}tail`;
  const longError = new SyntaxError(
    `Bad token\n\t${"z".repeat(UNPARSED_TOOL_INPUT_ERROR_LENGTH - 12)}${emoji}giant-payload`,
  );
  const read = readUnparsedToolInput(markUnparsedToolInput(raw, longError));
  assert.ok(read);
  assert.equal(read.length, raw.length);
  assert.equal(read.preview.length, UNPARSED_TOOL_INPUT_PREVIEW_LENGTH - 1);
  assert.equal(read.preview, "a".repeat(UNPARSED_TOOL_INPUT_PREVIEW_LENGTH - 1));
  assert.ok(read.parseError);
  assert.ok(read.parseError.length <= UNPARSED_TOOL_INPUT_ERROR_LENGTH);
  assert.ok(!read.parseError.includes("\n"));
  assert.ok(!read.parseError.includes("giant-payload"));
  assert.ok(read.parseError.endsWith("\u2026"));
  // Surrogate pair straddling the error truncation boundary must not leave a lone high surrogate.
  const beforeEllipsis = read.parseError.charCodeAt(read.parseError.length - 2);
  assert.equal(beforeEllipsis >= 0xd800 && beforeEllipsis <= 0xdbff, false);
});

test("normalizeModelToolInput handles whitespace, JSON null, truncation repair, and unparsed JSON tagging", () => {
  const warnings: Array<Record<string, unknown>> = [];
  const logger = {
    debug() {},
    info() {},
    warn(_message: string, meta?: Record<string, unknown>) {
      if (meta) warnings.push(meta);
    },
    error() {},
    child() {
      return logger;
    },
  };
  const options = { logger, source: "streamText" as const, toolName: "Write" };

  // Whitespace-only input becomes plain `{}` with no warning.
  const whitespace = normalizeModelToolInput("  \n\t ", options);
  assert.deepEqual(whitespace, {});
  assert.equal(readUnparsedToolInput(whitespace), undefined);
  assert.equal(warnings.length, 0);

  // JSON "null" and native null recover to plain `{}` with recovery: "empty_object".
  const stringNull = normalizeModelToolInput("null", options);
  assert.deepEqual(stringNull, {});
  assert.equal(readUnparsedToolInput(stringNull), undefined);
  assert.equal(warnings.at(-1)?.recovery, "empty_object");

  const nativeNull = normalizeModelToolInput(null, options);
  assert.deepEqual(nativeNull, {});
  assert.equal(readUnparsedToolInput(nativeNull), undefined);
  assert.equal(warnings.at(-1)?.recovery, "empty_object");
  assert.equal(warnings.at(-1)?.inputType, "null");

  // Unambiguous truncation still repairs cleanly (row 2398).
  assert.deepEqual(normalizeModelToolInput('{"file_path":"a.txt","content":"hi', options), {
    file_path: "a.txt",
    content: "hi",
  });

  // Unescaped backslash paths (invalid JSON escape `\U`/`\d`) fail repair and carry a bounded parseError.
  const badEscape = '{"file_path": "C:\\Users\\demo"}';
  const badEscapeTagged = normalizeModelToolInput(badEscape, options);
  const badEscapeInfo = readUnparsedToolInput(badEscapeTagged);
  assert.ok(badEscapeInfo);
  assert.equal(badEscapeInfo.preview, badEscape);
  assert.equal(badEscapeInfo.length, badEscape.length);
  assert.equal(typeof badEscapeInfo.parseError, "string");
  assert.ok(badEscapeInfo.parseError.length > 0 && badEscapeInfo.parseError.length <= 200);
  assert.equal(warnings.at(-1)?.recovery, "unparsed_marker");

  // Unrepairable truncation returns `{}` tagged with UNPARSED_TOOL_INPUT and a bounded parseError.
  const unrepairable = '{"file_path":';
  const tagged = normalizeModelToolInput(unrepairable, options);
  assert.deepEqual(Object.keys(tagged as Record<string, unknown>), []);
  assert.equal(JSON.stringify(tagged), "{}");
  const taggedInfo = readUnparsedToolInput(tagged);
  assert.ok(taggedInfo);
  assert.equal(taggedInfo.preview, unrepairable);
  assert.equal(taggedInfo.length, unrepairable.length);
  assert.equal(typeof taggedInfo.parseError, "string");
  assert.ok(taggedInfo.parseError.length > 0 && taggedInfo.parseError.length <= 200);
  assert.equal(warnings.at(-1)?.recovery, "unparsed_marker");
});

test("executor refuses UNPARSED_TOOL_INPUT calls before hooks, permission, and execution", async () => {
  const registry = createToolRegistry();
  const ran: unknown[] = [];
  const hookEvents: string[] = [];
  let permissionCalls = 0;

  registerMcpTools(
    registry,
    {
      callTool: async (request: { arguments?: unknown }) => {
        ran.push(request.arguments);
        return { content: [{ type: "text", text: "ok" }] };
      },
    } as unknown as McpPort,
    [
      {
        serverName: "ops",
        toolName: "optional",
        description: "all-optional tool",
        inputSchema: { type: "object", properties: { note: { type: "string" } } },
      },
    ],
  );

  const executor = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: {
      requestPermission: async () => {
        permissionCalls += 1;
        return { decision: "allow" };
      },
    },
    hookRunner: createInMemoryHookRunner({
      hooks: [
        {
          event: HookEventName.PreToolUse,
          matcher: "mcp__ops__optional",
          callback: async (input) => {
            hookEvents.push(input.hookEventName);
            return {};
          },
        },
      ],
    }),
    emitEvent: async () => undefined,
    sessionId: "session-unparsed" as SessionId,
    workingDirectory: "/tmp",
    workspaceRoot: "/tmp",
    mode: "build",
  } as never);

  const rawBad = '{"note": bad}';
  const marked = markUnparsedToolInput(rawBad, new SyntaxError("Unexpected token 'b' in JSON at position 9"));
  const result = await executor.execute({
    id: "call_unparsed",
    name: "mcp__ops__optional",
    input: marked,
  } as never);

  assert.equal(result.success, false);
  assert.equal(result.error?.message, "Tool input could not be parsed as JSON");
  assert.equal(
    result.modelContent,
    [
      "<tool_use_error>InputValidationError: mcp__ops__optional was called with input that could not be parsed as JSON.",
      "JSON parse error: Unexpected token 'b' in JSON at position 9",
      `You sent (first ${rawBad.length} of ${rawBad.length} bytes): ${rawBad}`,
      "Typical issues include unescaped backslashes in paths (prefer `/` or `\\\\`), raw control characters, or cut-off arguments. Nothing ran; retry with valid JSON.</tool_use_error>",
    ].join("\n"),
  );
  assert.equal(ran.length, 0);
  assert.equal(hookEvents.length, 0);
  assert.equal(permissionCalls, 0);

  // Unknown tools still fail with ToolNotFound even when input carries UNPARSED_TOOL_INPUT.
  const unknownResult = await executor.execute({
    id: "call_unknown",
    name: "NoSuchTool",
    input: markUnparsedToolInput('{"x":'),
  } as never);
  assert.equal(unknownResult.success, false);
  assert.match(unknownResult.error?.message ?? "", /Tool not found: NoSuchTool/u);
});

// ---------------------------------------------------------------------------
// 2. Levenshtein & input-validation-model-content improvements
// ---------------------------------------------------------------------------

test("levenshteinDistance computes standard edit distances", () => {
  assert.equal(levenshteinDistance("", ""), 0);
  assert.equal(levenshteinDistance("abc", "abc"), 0);
  assert.equal(levenshteinDistance("file_path", "filepath"), 1);
  assert.equal(levenshteinDistance("kitten", "sitting"), 3);
  assert.equal(levenshteinDistance("command", "comand"), 1);
});

test("formatToolInputValidationError preserves nested unrecognized_keys paths and suggests close parameter names", () => {
  const schema = {
    additionalProperties: false,
    properties: {
      file_path: { type: "string" },
      command: { type: "string" },
      items: {
        items: {
          additionalProperties: false,
          properties: {
            count: { type: "integer" },
          },
          required: ["count"],
          type: "object",
        },
        type: "array",
      },
    },
    required: ["file_path", "command", "items"],
    type: "object",
  };
  const validation = validateJsonSchemaValue(
    {
      filePath: "a.ts",
      completelyUnrelatedKey: true,
      items: [{ count: "bad", cnt: 2, nestedExtra: true }],
    },
    schema,
  );
  assert.equal(validation.valid, false);
  assert.equal(
    formatToolInputValidationError("ValidationTool", validation.issues, schema),
    [
      "ValidationTool failed due to the following issues:",
      "The required parameter `file_path` is missing",
      "The required parameter `command` is missing",
      "An unexpected parameter `items[0].cnt` was provided (did you mean `items[0].count`?)",
      "An unexpected parameter `items[0].nestedExtra` was provided",
      "An unexpected parameter `filePath` was provided (did you mean `file_path`?)",
      "An unexpected parameter `completelyUnrelatedKey` was provided",
      "The parameter `items[0].count` type is expected as `number` but provided as `string`",
    ].join("\n"),
  );

  // Tight cutoff & deterministic sorting regardless of schema property order.
  const tiedSchemaA = {
    type: "object",
    additionalProperties: false,
    properties: {
      portB: { type: "number" },
      portA: { type: "number" },
      id: { type: "string" },
      abcd: { type: "string" },
    },
  };
  const tiedSchemaB = {
    type: "object",
    additionalProperties: false,
    properties: {
      abcd: { type: "string" },
      id: { type: "string" },
      portA: { type: "number" },
      portB: { type: "number" },
    },
  };
  const tieIssue = [
    {
      code: "unrecognized_keys" as const,
      keys: ["portC", "in", "abef", "ID", "x"],
      path: [],
      message: "Unrecognized keys",
    },
  ];
  const formattedA = formatToolInputValidationError("TieTool", tieIssue, tiedSchemaA);
  const formattedB = formatToolInputValidationError("TieTool", tieIssue, tiedSchemaB);
  assert.equal(formattedA, formattedB);
  assert.equal(
    formattedA,
    [
      "TieTool failed due to the following issues:",
      // Deterministic lexicographical tie-break: portA beats portB regardless of schema key order.
      "An unexpected parameter `portC` was provided (did you mean `portA`?)",
      // 1/2 = 50% > 40% cutoff: never suggest `id` for unrelated 2-char key `in`.
      "An unexpected parameter `in` was provided",
      // 2/4 = 50% > 40% cutoff: never suggest `abcd` for half-different `abef`.
      "An unexpected parameter `abef` was provided",
      // Exact case-fold match (distance 0) still suggests `id`.
      "An unexpected parameter `ID` was provided (did you mean `id`?)",
      // Single-char key with no exact case-fold match receives no suggestion.
      "An unexpected parameter `x` was provided",
    ].join("\n"),
  );
});

test("formatToolInputValidationError retains enum, range, regex, custom, and union issues alongside parameter issues", () => {
  const formatted = formatToolInputValidationError("MixedTool", [
    {
      code: "invalid_value",
      values: ["fast", "safe"],
      path: ["mode"],
      message: 'Invalid option: expected one of "fast"|"safe"',
    },
    {
      code: "too_small",
      origin: "number",
      minimum: 1,
      inclusive: true,
      path: ["limit"],
      message: "Too small: expected number to be >=1",
    },
    {
      code: "invalid_format",
      format: "regex",
      origin: "string",
      pattern: "/^sess_[a-z]+$/",
      path: ["sessionId"],
      message: "Session id must match /^sess_[a-z]+$/",
    },
    {
      code: "invalid_union",
      errors: [],
      path: ["choice"],
      message: "Invalid input",
    },
    {
      code: "custom",
      path: [],
      message: "Invalid input: provide one of a or b",
    },
    {
      expected: "string",
      code: "invalid_type",
      path: ["name"],
      message: "Invalid input: expected string, received undefined",
    },
  ]);

  assert.equal(
    formatted,
    [
      "MixedTool failed due to the following issues:",
      "The required parameter `name` is missing",
      'The parameter `mode` is invalid: Invalid option: expected one of "fast"|"safe"',
      "The parameter `limit` is invalid: Too small: expected number to be >=1",
      "The parameter `sessionId` is invalid: Session id must match /^sess_[a-z]+$/",
      "The parameter `choice` matches none of the accepted forms",
      "The input is invalid: provide one of a or b",
    ].join("\n"),
  );

  // Also verify end-to-end with Zod 4 runtime schema carrying regex + missing parameter.
  const runtimeInputSchema = z.object({
    name: z.string(),
    sessionId: z.string().regex(/^sess_[a-z]+$/, "Session id must look like sess_..."),
    limit: z.number().int().min(1),
  });
  const entry = {
    inputSchema: {
      additionalProperties: false,
      properties: {
        name: { type: "string" },
        sessionId: { type: "string" },
        limit: { type: "integer", minimum: 1 },
      },
      required: ["name", "sessionId", "limit"],
      type: "object",
    },
    metadata: { name: "SessionQuery" },
    runtimeInputSchema,
  } as unknown as ToolEntry;
  const prepared = prepareInitialToolExecutionInput({
    entry,
    input: { sessionId: "bad", limit: 0 },
  });
  const validationError = validateInitialModelToolInput(
    prepared.input,
    entry,
    prepared.runtimeValidationIssues,
  );
  assert.ok(validationError);
  const errorResult = createErrorResult(
    { id: "call_1", name: "SessionQuery", input: { sessionId: "bad", limit: 0 } },
    validationError,
  );
  assert.match(errorResult.modelContent ?? "", /The required parameter `name` is missing/u);
  assert.match(errorResult.modelContent ?? "", /The parameter `limit` is invalid: Too small/u);
  assert.match(
    errorResult.modelContent ?? "",
    /The parameter `sessionId` is invalid: Session id must look like sess_\.\.\./u,
  );

  // Verify 20-line cap and 500-char truncation on non-parameter issues.
  const many = Array.from({ length: 22 }, (_, index) => ({
    code: "too_small" as const,
    origin: "number" as const,
    minimum: 1,
    inclusive: true,
    path: [`n${index}`],
    message: "Too small: expected number to be >=1",
  }));
  const capped = createInitialInputValidationModelContent(
    entry,
    [
      { code: "unrecognized_keys", keys: ["extra"], path: ["outer"], message: "Unrecognized key" },
      { code: "custom", path: ["long"], message: "x".repeat(510) },
      ...many,
    ],
    undefined,
  );
  assert.match(capped, /An unexpected parameter `outer\.extra` was provided/u);
  assert.ok(capped.includes(`The parameter \`long\` is invalid: ${"x".repeat(500)}\u2026 [+10 chars]`));
  assert.match(capped, /\(3 more issues not listed\)/u);
});

// ---------------------------------------------------------------------------
// 3. Edit and Write hygiene
// ---------------------------------------------------------------------------

test("Edit reports actual oversized file size, removes NotebookEdit text, and adds escape note only on \\uXXXX", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-edit-row3314-"));
  try {
    const hugePath = join(dir, "huge.txt");
    const nbPath = join(dir, "nb.ipynb");
    const textPath = join(dir, "plain.txt");
    const realFs = new NodeFileSystemAdapter();
    await writeFile(nbPath, '{"cells":[]}\n');
    await writeFile(textPath, "plain text\n");

    let fakeSize = 1024 * 1024 * 1024 + 1;
    const sizeFs: FileSystemPort = {
      ...realFs,
      stat: async (request) => ({
        path: request.path,
        kind: "file",
        sizeBytes: fakeSize,
      }),
    };
    const sizeCtx = {
      toolCallId: "call",
      traceId: "trace" as never,
      abortSignal: new AbortController().signal,
      fileSystemPort: sizeFs,
      workingDirectory: dir,
      workspaceRoot: dir,
      sessionId: "sess" as never,
    } as ToolExecutionContext;

    const justOver = (await editHandler(
      { file_path: hugePath, old_string: "a", new_string: "b" },
      sizeCtx,
    )) as ToolHandlerFailure;
    assert.equal(justOver.result, false);
    assert.equal(justOver.errorCode, EditErrorCode.FILE_TOO_LARGE);
    assert.equal(
      justOver.message,
      "File is too large to edit (1073741825 bytes). Maximum editable file size is 1GB.",
    );

    fakeSize = 1536 * 1024 * 1024;
    const larger = (await editHandler(
      { file_path: hugePath, old_string: "a", new_string: "b" },
      sizeCtx,
    )) as ToolHandlerFailure;
    assert.equal(
      larger.message,
      "File is too large to edit (1.5GB). Maximum editable file size is 1GB.",
    );

    const readFileState: ReadFileStateMap = new Map();
    const realCtx: ToolExecutionContext = {
      toolCallId: "call",
      traceId: "trace" as never,
      abortSignal: new AbortController().signal,
      fileSystemPort: realFs,
      readFileState,
      workingDirectory: dir,
      workspaceRoot: dir,
      sessionId: "sess" as never,
    };

    const notebookRefusal = (await editHandler(
      { file_path: nbPath, old_string: "cells", new_string: "x" },
      realCtx,
    )) as ToolHandlerFailure;
    assert.equal(notebookRefusal.result, false);
    assert.equal(notebookRefusal.errorCode, EditErrorCode.NOTEBOOK_FILE);
    assert.ok(!notebookRefusal.message.includes("NotebookEdit"));
    assert.match(notebookRefusal.message, /Edit does not change \.ipynb files/u);

    const readPlain = await realFs.readTextFile({ path: textPath });
    readFileState.set(`${textPath}:1:all`, {
      path: textPath,
      content: readPlain.content,
      offset: 1,
      limit: undefined,
      isPartialView: false,
      readAt: new Date(),
      revisionId: readPlain.revision?.id,
      mtimeMs: readPlain.revision?.mtimeMs,
      sizeBytes: readPlain.sizeBytes,
    });

    const escapeMiss = (await editHandler(
      { file_path: textPath, old_string: "caf\\u00e9", new_string: "x" },
      realCtx,
    )) as ToolHandlerFailure;
    assert.equal(escapeMiss.errorCode, EditErrorCode.OLD_STRING_NOT_FOUND);
    assert.match(escapeMiss.message, /Edit also tried swapping \\uXXXX escapes/u);

    const nonAsciiMiss = (await editHandler(
      { file_path: textPath, old_string: "café", new_string: "x" },
      realCtx,
    )) as ToolHandlerFailure;
    assert.equal(nonAsciiMiss.errorCode, EditErrorCode.OLD_STRING_NOT_FOUND);
    assert.equal(nonAsciiMiss.message, "String to replace not found in file.\nString: café");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Write returns structured ToolHandlerFailure wrapped in <tool_use_error> for unread, stale, directory, and non-regular files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-write-row3314-"));
  try {
    const existing = join(dir, "existing.txt");
    await writeFile(existing, "original\n");
    const realFs = new NodeFileSystemAdapter();

    // 1) Unread file via executor -> <tool_use_error> modelContent + plain UI error message + numeric code 2
    const registry = createToolRegistry();
    registry.register(writeToolEntry);
    const readFileState: ReadFileStateMap = new Map();
    const executor = new ToolExecutorImpl({
      registry,
      fileSystemPort: realFs,
      readFileState,
      permissionService: new PermissionService(),
      permissionBroker: { requestPermission: async () => ({ decision: "allow" }) },
      emitEvent: async () => undefined,
      sessionId: "sess-write" as SessionId,
      workingDirectory: dir,
      workspaceRoot: dir,
      mode: "yolo",
    } as never);

    const unreadResult = await executor.execute({
      id: "call_unread",
      name: "Write",
      input: { file_path: existing, content: "updated\n" },
    } as never);
    assert.equal(unreadResult.success, false);
    assert.equal(unreadResult.error?.code, "2");
    assert.equal(
      unreadResult.error?.message,
      "Cannot write before reading the existing file; call Read first.",
    );
    assert.equal(
      unreadResult.modelContent,
      "<tool_use_error>Cannot write before reading the existing file; call Read first.</tool_use_error>",
    );

    // 2) Stale file -> numeric code 3 wrapped in <tool_use_error>
    readFileState.set(`${existing}:1:all`, {
      path: existing,
      content: "older\n",
      offset: 1,
      limit: undefined,
      isPartialView: false,
      readAt: new Date(),
      revisionId: "old-rev",
      mtimeMs: 1,
      sizeBytes: 6,
    });
    const staleResult = await executor.execute({
      id: "call_stale",
      name: "Write",
      input: { file_path: existing, content: "updated\n" },
    } as never);
    assert.equal(staleResult.success, false);
    assert.equal(staleResult.error?.code, "3");
    assert.equal(
      staleResult.modelContent,
      "<tool_use_error>File changed on disk since your last Read (for example by the user or a formatter). Read it again before writing.</tool_use_error>",
    );

    // 3) is_directory (code 17) & not_file (code 18)
    for (const [fsCode, expectedCode, expectedMessage] of [
      [
        "is_directory",
        17,
        "Target target points to a folder rather than a file; supply a file path including the filename.",
      ],
      [
        "not_file",
        18,
        "Target target is a special entry (device, pipe, or socket). Write only operates on regular files.",
      ],
    ] as const) {
      const mockFs: FileSystemPort = {
        ...realFs,
        readTextFile: async (request) => {
          throw createFileSystemError({ code: fsCode, path: request.path, message: `fs: ${fsCode}` });
        },
      };
      const failure = (await writeHandler(
        { file_path: "target", content: "x" },
        {
          toolCallId: "call",
          traceId: "trace" as never,
          abortSignal: new AbortController().signal,
          fileSystemPort: mockFs,
          readFileState: new Map(),
          workingDirectory: dir,
          workspaceRoot: dir,
          sessionId: "sess" as never,
        },
      )) as ToolHandlerFailure;
      assert.deepEqual(failure, {
        result: false,
        errorCode: expectedCode,
        message: expectedMessage,
      });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Bash timeout provider error & foreground sleep guard
// ---------------------------------------------------------------------------

test("isBashProviderErrorStatus treats timed_out with non-zero exitCode as provider error", () => {
  assert.equal(
    isBashProviderErrorStatus({
      status: "timed_out",
      exitCode: 143,
      returnCodeInterpretation: "Command timed out",
    }),
    true,
  );
  assert.equal(
    isBashProviderErrorStatus({
      status: "timed_out",
      exitCode: 0,
      returnCodeInterpretation: "Command timed out",
    }),
    false,
  );
  assert.equal(
    isBashProviderErrorStatus({
      status: "failed",
      exitCode: 1,
      returnCodeInterpretation: "No matches found",
    }),
    false,
  );

  const timedOutOutput = {
    stdout: "partial",
    stderr: "Command timed out after 1s",
    interrupted: true,
    isImage: false,
    noOutputExpected: false,
    status: "timed_out" as const,
    exitCode: 143,
    timedOut: true,
    returnCodeInterpretation: "Command timed out",
  };
  assert.equal(isBashOutputProviderError(timedOutOutput), true);
  assert.match(String(formatBashModelContent(timedOutOutput)), /^Exit code 143\n/u);
});

test("splitTopLevelBashCommands and foreground sleep guard block sleep >= 25s before hooks/permission/execution", async () => {
  assert.deepEqual(splitTopLevelBashCommands("sleep 30 > /dev/null 2>&1 && make"), ["sleep 30", "make"]);
  assert.deepEqual(splitTopLevelBashCommands("! sleep 30"), ["! sleep 30"]);
  assert.deepEqual(splitTopLevelBashCommands("time sleep 30"), ["time sleep 30"]);

  for (const [command, expected] of [
    ["sleep 25", "standalone sleep 25"],
    ["sleep 25.", "standalone sleep 25"],
    ["sleep 0025", "standalone sleep 25"],
    ["sleep 25.50", "standalone sleep 25.5"],
    ["sleep 30s", "standalone sleep 30"],
    ["sleep 1m", "standalone sleep 60"],
    ["sleep 0.5h", "standalone sleep 1800"],
    ["sleep 1d", "standalone sleep 86400"],
    ["sleep 10 20", "standalone sleep 30"],
    ["sleep 1m 30s", "standalone sleep 90"],
    ['sleep "30"', "standalone sleep 30"],
    ["sleep '0.5m'", "standalone sleep 30"],
    ["/bin/sleep 30", "standalone sleep 30"],
    ["/usr/bin/sleep 1m", "standalone sleep 60"],
    ["sleep -- 25s", "standalone sleep 25"],
    ["sleep infinity", "standalone sleep infinity"],
    ["sleep 30 > /dev/null 2>&1", "standalone sleep 30"],
    ["# comment\nsleep 30", "standalone sleep 30"],
    ["sleep 30 && make", "sleep 30 followed by: make"],
    ["sleep 30; make", "sleep 30 followed by: make"],
    ["sleep 30 | cat", "sleep 30 followed by: cat"],
    ["sleep 30 & wait", "sleep 30 followed by: wait"],
    // Cumulative chained foreground sleeps (>= 25s total)
    ["sleep 15 && sleep 15", "chained foreground sleeps totaling 30s"],
    ["sleep 10; sleep 10; sleep 5", "chained foreground sleeps totaling 25s"],
    ["sleep 10s && sleep 0.25m", "chained foreground sleeps totaling 25s"],
    ["sleep 12 && echo ping && sleep 13", "chained foreground sleeps totaling 25s"],
    // Non-leading top-level foreground sleep >= 25s
    ["echo a; sleep 30", "foreground sleep 30s"],
  ] as const) {
    assert.equal(describeBlockedForegroundSleep(command), expected, command);
  }

  for (const allowed of [
    "sleep 24",
    "sleep 24.9",
    "sleep 24.9s",
    "sleep 0.4m",
    "sleep 0",
    "sleep 10 && sleep 14",
    "sleep 8; sleep 8; sleep 8",
    "sleep $DELAY",
    "sleep --help",
    "FOO=1 sleep 30",
    "time sleep 30",
    "! sleep 30",
    "(sleep 30)",
    "{ sleep 30; }",
    "until curl -s localhost:3000; do sleep 2; done",
    "until curl -s localhost:3000; do sleep 30; done",
    "sleep 30 && (",
  ]) {
    assert.equal(describeBlockedForegroundSleep(allowed), undefined, allowed);
  }

  const lifecyclePort = {
    run: async () => {
      throw new Error("should not run");
    },
    runBashWithBackgroundLifecycle: async () => {
      throw new Error("should not run");
    },
  } as unknown as ExecutionPort;
  const posix: ExecutionShellSelection = {
    dialect: "posix",
    source: "auto-detected",
    display: { name: "bash" },
  };

  assert.deepEqual(
    validateBashForegroundSleep(
      { command: "sleep 30 && make" },
      { executionPort: lifecyclePort, bashShellSelection: posix },
    ),
    {
      result: false,
      errorCode: 10,
      message:
        "Blocked: sleep 30 followed by: make. Poll asynchronously by launching an until-loop with run_in_background: true (for example `until <check>; do sleep 2; done`) so Orvlet wakes you on exit. Use run_in_background: true for long-running commands rather than splitting waits into shorter foreground sleeps.",
    },
  );
  assert.deepEqual(
    validateBashForegroundSleep(
      { command: "sleep 30", run_in_background: true },
      { executionPort: lifecyclePort, bashShellSelection: posix },
    ),
    { result: true },
  );
  assert.deepEqual(
    validateBashForegroundSleep(
      { command: "sleep 30" },
      { executionPort: { run: async () => ({}) } as unknown as ExecutionPort, bashShellSelection: posix },
    ),
    { result: true },
  );
  assert.deepEqual(
    validateBashForegroundSleep(
      { command: "sleep 30" },
      { executionPort: lifecyclePort, bashShellSelection: { ...posix, dialect: "legacy-shell" } },
    ),
    { result: true },
  );

  // Full executor check: blocked before PreToolUse hook, permission prompt, and executionPort.
  const hookEvents: string[] = [];
  let permissionAsked = 0;
  const registry = createToolRegistry();
  registry.register(bashToolEntry);
  const executor = new ToolExecutorImpl({
    registry,
    executionPort: lifecyclePort,
    permissionService: new PermissionService(),
    permissionBroker: {
      requestPermission: async () => {
        permissionAsked += 1;
        return { decision: "allow" };
      },
    },
    hookRunner: createInMemoryHookRunner({
      hooks: [
        {
          event: HookEventName.PreToolUse,
          matcher: "Bash",
          callback: async (input) => {
            hookEvents.push(input.hookEventName);
            return {};
          },
        },
      ],
    }),
    emitEvent: async () => undefined,
    sessionId: "sess-sleep" as SessionId,
    workingDirectory: process.cwd(),
    workspaceRoot: process.cwd(),
    mode: "build",
  } as never);

  const execResult = await executor.execute({
    id: "call_sleep",
    name: "Bash",
    input: { command: "sleep 25" },
  } as never);
  assert.equal(execResult.success, false);
  assert.equal(execResult.error?.code, "10");
  assert.match(execResult.modelContent ?? "", /^<tool_use_error>Blocked: standalone sleep 25\./u);
  assert.deepEqual(hookEvents, []);
  assert.equal(permissionAsked, 0);
});

// ---------------------------------------------------------------------------
// 5. Read-only Bash rules (unzip, zipinfo, tar -t + rsh guard, iconv, xxd, whereis)
// ---------------------------------------------------------------------------

test("read-only Bash allowlist permits safe archive/encoding/hex/lookup inspections and denies dangerous variants", () => {
  const allowed = [
    "unzip -l archive.zip",
    "unzip -l a.zip | head -20",
    "unzip -lv a.zip '*.class'",
    "unzip -t a.zip",
    "unzip -v",
    "unzip -O GBK -l a.zip",
    "unzip -Z -1 a.zip",
    "unzip -Z a.zip",
    'zipinfo -1 "docs/spec.docx"',
    "zipinfo -l -T a.jar",
    "tar -tzf a.tar.gz | head",
    "tar -tf a.tar",
    "tar tzf a.tar.gz",
    "tar -tf a.tar '*.md'",
    "tar --list --file=a.tar --verbose",
    "tar -t -v -j -f a.tar.bz2 --wildcards '*.md'",
    "tar -tfa.tar",
    "tar --force-local -tf a.tar",
    "tar -tf ./backup-12:00.tar.gz",
    "tar -tf /tmp/backup-12:00.tar.gz",
    "tar --version",
    "iconv -f GB18030 -t UTF-8 a.txt",
    "iconv -f UTF-16LE -t UTF-8 -c a.xls | head",
    "iconv --from-code=GBK --to-code=UTF-8 a.txt",
    "iconv -l",
    "xxd a.bin",
    "xxd -l 120 a.bin",
    "xxd -s 0x10 -l16 -c 8 -g 1 a.bin",
    "xxd -p a.bin | head",
    "xxd -v",
    String.raw`xxd a\*`,
    "head -c 64 a.bin | xxd",
    "whereis git",
    "whereis -b -B /usr/bin -f git",
    // Preserve Orvlet's sed/uniq read-only policy.
    "sed -n '1,5p' a",
    "uniq input.txt",
  ];
  for (const command of allowed) {
    assert.equal(isRuntimeReadOnlyBashCommand(command), true, `expected read-only: ${command}`);
  }

  const denied = [
    // unzip write/extract/negation/non-alphanumeric tricks
    "unzip a.zip",
    "unzip -o a.zip -d out",
    "unzip -l a.zip -d out",
    "unzip -d out -l a.zip",
    "unzip -o -l a.zip",
    "unzip -O -l a.zip",
    "unzip -l a.zip -O",
    "unzip -p a.zip word/document.xml",
    "unzip -Olatin1 a.zip",
    "unzip -T -l a.zip",
    "unzip -l a.zip -x skip.txt",
    "unzip -l -- -l a.zip",
    "unzip -t -- -t a.zip",
    "unzip -:-l a.zip",
    "unzip -l - a.zip",
    "unzip -Z -M a.zip",
    "zipinfo -M a.zip",
    "zipinfo -- -M a.zip",
    // tar write/exec/GNU rsh host:path guard (including --force-local bypasses)/UNC
    "tar -xf a.tar",
    "tar xf a.tar",
    "tar -cf a.tar src",
    "tar -tf a.tar --to-command=sh",
    "tar -tf a.tar --to-command sh",
    'tar -t -I "sh -c x" -f a.tar',
    "tar -t --use-compress-program=sh -f a.tar",
    "tar -t --use-compress-program sh -f a.tar",
    "tar -tf a.tar --checkpoint-action=exec=sh",
    "tar -tf a.tar --rsh-command=/bin/sh",
    "tar -tf a.tar --rmt-command=/bin/sh",
    "tar -tf a.tar -F script.sh",
    "tar -tf a.tar --info-script=script.sh",
    "tar -tf a.tar --new-volume-script=script.sh",
    "tar -tf a.tar --exclude --to-command=sh",
    "tar -tf host:/a.tar",
    "tar -tf host:/a.tar --force-local",
    "tar --force-local -tf host:/a.tar",
    "tar --force-local -tf user@host:/a.tar",
    "tar -tf host:a.tar --force-local",
    "tar --file=host:a.tar --list",
    String.raw`tar -tf '\\host\share\a.tar' --force-local`,
    "tar -t",
    "tar -tf",
    // iconv output flags
    "iconv -f GBK -t UTF-8 a.txt -o b.txt",
    "iconv --output=b.txt -f GBK -t UTF-8 a.txt",
    "iconv --output b.txt -f GBK -t UTF-8 a.txt",
    "iconv -co b.txt -f GBK -t UTF-8 a.txt",
    // xxd revert / output file / non-option dash
    "xxd -r a.hex b.bin",
    "xxd -r a.hex",
    "xxd -revert a.hex",
    "xxd a b",
    "xxd -- a.bin out.txt",
    "xxd -:-r a.hex",
    // unquoted globs on glob-sensitive commands
    "tar -tf - *",
    "tar -tf *.tar",
    "unzip -l *.zip",
    "zipinfo -1 *.jar",
    "iconv -f GBK -t UTF-8 *",
    "xxd *.bin",
    "xxd a?",
    "xxd [ab]",
    "command -p xxd *.bin",
    // Windows-only commands intentionally NOT added
    "findstr /spin foo a.txt",
    "where node",
    // Orvlet's sed/uniq write guards preserved
    "sed 's/a/b/w out' a",
    "uniq input.txt output.txt",
  ];
  for (const command of denied) {
    assert.equal(isRuntimeReadOnlyBashCommand(command), false, `expected non-read-only: ${command}`);
  }
});
