// Pure-CPU verification for `specs/qwen-execution-hardening.md` core editing, guards,
// context estimation, microcompaction disarming, and compaction upgrades (Items #4, #7, #8b, #10, #11, #12).
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  markIncompleteRepairedToolInput,
  type ModelToolContract,
} from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { estimateMessageTokens, estimateTextTokensCjkAware } from "../src/compact/manual.ts";
import {
  isPersistedOutputStub,
  maybeLocalMicrocompactMessages,
} from "../src/compact/microcompact.ts";
import {
  DEFAULT_AUTOCOMPACT_MAX_TOOL_IMAGES,
  countActiveToolImages,
  shouldAutoCompact,
} from "../src/compact/policy.ts";
import { endsInsideTag, hasUnclosedStateSnapshot } from "../src/compact/prompt.ts";
import { applyForkPrefix, hasByteIdenticalToolPrefix } from "../src/runtime/fork-prefix.ts";
import { maybeLocalMicrocompactRuntimeEntries } from "../src/runtime/helpers/compact.ts";
import {
  buildCacheSharingCompactRequest,
  formatCompactSummaryOrThrow,
} from "../src/runtime/methods/compact-active-helpers.ts";
import {
  clampMaxOutputTokensForWindow,
  parseObservedServerContextCeiling,
  resolveModelStepMaxOutputTokens,
} from "../src/runtime/methods/model-token-limits.ts";
import { findEditMatch } from "../src/tool/edit-matchers.ts";
import {
  formatEditConfirmationSnippet,
  maybeAugmentOldStringForDeletion,
} from "../src/tool/edit-qwen-helpers.ts";
import { createIncompleteRepairedMutatingToolInputError } from "../src/tool/executor/validation.ts";
import { editToolEntry } from "../src/tool/handlers/edit.ts";
import { grepToolEntry } from "../src/tool/handlers/grep.ts";
import { readToolEntry } from "../src/tool/handlers/read.ts";
import { writeToolEntry } from "../src/tool/handlers/write.ts";
import {
  createReadFileStateMap,
  findLatestReadFileState,
} from "../src/tool/read-file-state.ts";
import { formatPersistedOutputEnvelope } from "../src/tool/result-persistence-format.ts";
import type { ToolExecutionContext } from "../src/tool/types.ts";

function createToolContext(root: string, readFileState = createReadFileStateMap()): ToolExecutionContext {
  return {
    toolCallId: "call-qwen-core",
    traceId: "trace-qwen-core" as never,
    abortSignal: new AbortController().signal,
    fileSystemPort: new NodeFileSystemAdapter(),
    readFileState,
    workingDirectory: root,
    workspaceRoot: root,
    sessionId: "session-qwen-core" as never,
  };
}

test("#4 disarms ReadFileState when microcompaction clears a Read result and protects <persisted-output> stubs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "qwen-micro-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const filePath = join(root, "alpha.ts");
  await writeFile(filePath, "export const alpha = 1;\n".repeat(40), "utf8");

  const readFileState = createReadFileStateMap();
  const ctx = createToolContext(root, readFileState);
  const firstRead = await readToolEntry.handler({ file_path: filePath }, ctx);
  assert.ok(firstRead && typeof firstRead === "object" && !("result" in firstRead));
  assert.ok(findLatestReadFileState(readFileState, filePath), "Read seeded ReadFileState");

  const entries = [
    { message: { role: "user" as const, content: "Inspect alpha.ts" } },
    {
      message: {
        role: "assistant" as const,
        content: "",
        toolCalls: [{ id: "tc_old_read", name: "Read", input: { file_path: filePath } }],
      },
    },
    {
      message: {
        role: "tool" as const,
        toolCallId: "tc_old_read",
        toolName: "Read",
        content: "export const alpha = 1;\n".repeat(120),
      },
    },
    {
      message: {
        role: "assistant" as const,
        content: "",
        toolCalls: [{ id: "tc_recent_bash", name: "Bash", input: { command: "echo ok" } }],
      },
    },
    {
      message: {
        role: "tool" as const,
        toolCallId: "tc_recent_bash",
        toolName: "Bash",
        content: "ok",
      },
    },
  ];

  const compacted = maybeLocalMicrocompactRuntimeEntries({
    entries: entries as never,
    readFileState,
    workingDirectory: root,
    config: {
      thresholdTokens: 100,
      keepRecentToolResults: 1,
      minTokenSavings: 10,
      elision: { enabled: false },
    },
  });
  assert.ok(compacted.payload, "microcompaction cleared the older Read result");
  assert.equal(
    findLatestReadFileState(readFileState, filePath),
    undefined,
    "ReadFileState entry must be evicted so re-Read never deadlocks on file_unchanged",
  );

  // Subsequent Read returns full content rather than file_unchanged.
  const secondRead = (await readToolEntry.handler({ file_path: filePath }, ctx)) as {
    type?: string;
    content?: string;
  };
  assert.notEqual(secondRead.type, "file_unchanged");
  assert.ok(secondRead.content?.includes("export const alpha = 1;"));

  // Persisted artifact stubs (<persisted-output>...) are never overwritten by microcompaction.
  const stub = "<persisted-output>\nOutput too large (40 KB). Full output saved to: /tmp/out.txt\n</persisted-output>";
  assert.equal(isPersistedOutputStub(stub), true);
  const stubResult = maybeLocalMicrocompactMessages({
    messages: [
      { role: "user", content: "run build" },
      { role: "assistant", content: "", toolCalls: [{ id: "tc_stub", name: "Bash", input: {} }] },
      { role: "tool", toolCallId: "tc_stub", toolName: "Bash", content: stub },
      { role: "assistant", content: "", toolCalls: [{ id: "tc_keep", name: "Bash", input: {} }] },
      { role: "tool", toolCallId: "tc_keep", toolName: "Bash", content: "recent" },
    ],
    config: { thresholdTokens: 1, keepRecentToolResults: 1, minTokenSavings: 1 },
  });
  assert.equal(stubResult.messages[2]?.content, stub);
});

test("#7 & #12a handle Qwen Unicode punctuation, bidirectional \\uXXXX, clean-line deletion, literal stale-read recovery, Grep read-credit, and ±4-line snippet", async (t) => {
  // Unicode space/dash matcher
  const contentWithUnicode = "const\u3000title = \"foo\u2014bar\";\n";
  const unicodeMatch = findEditMatch({
    content: contentWithUnicode,
    search: 'const title = "foo-bar";',
    replaceAll: false,
  });
  assert.equal(unicodeMatch.status, "matched");
  if (unicodeMatch.status === "matched") {
    assert.equal(unicodeMatch.strategy, "unicode_punctuation_normalized");
    assert.equal(unicodeMatch.actualString, 'const\u3000title = "foo\u2014bar";');
  }

  // Bidirectional \uXXXX matching (real char in search matches \uXXXX in file).
  const escapedFile = 'const label = "caf\\u00e9";\n';
  const biMatch = findEditMatch({
    content: escapedFile,
    search: 'const label = "café";',
    replaceAll: false,
  });
  assert.equal(biMatch.status, "matched");
  if (biMatch.status === "matched") {
    assert.equal(biMatch.strategy, "unicode_escape_normalized");
    assert.equal(biMatch.actualString, 'const label = "caf\\u00e9";');
  }

  // Clean-line deletion removes trailing/EOF adjacent newline.
  assert.equal(maybeAugmentOldStringForDeletion("a\nb\nc\n", "b", ""), "b\n");
  assert.equal(maybeAugmentOldStringForDeletion("a\nb", "b", ""), "\nb");

  // ±4-line snippet formatting.
  const snippet = formatEditConfirmationSnippet({
    newContent: ["l1", "l2", "l3", "l4", "l5", "EDITED", "l7", "l8", "l9", "l10", "l11"].join("\n"),
    editedText: "EDITED",
    radius: 4,
  });
  assert.ok(snippet.includes("2\tl2"));
  assert.ok(snippet.includes("6\tEDITED"));
  assert.ok(snippet.includes("10\tl10"));
  assert.equal(snippet.includes("1\tl1"), false);

  // Grep (`output_mode: "content"`) grants read credit for literal unique Edit, NEVER for Write.
  const root = await mkdtemp(join(tmpdir(), "qwen-grep-edit-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const target = join(root, "mod.ts");
  await writeFile(target, ["line1", "export const uniqueFlag = false;", "line3"].join("\n") + "\n", "utf8");

  const readFileState = createReadFileStateMap();
  const ctx = createToolContext(root, readFileState);
  await grepToolEntry.handler(
    { pattern: "uniqueFlag", path: target, output_mode: "content" },
    ctx,
  );
  assert.equal(findLatestReadFileState(readFileState, target)?.sourceTool, "Grep");

  // Write MUST still refuse (Grep credit is Edit-only!).
  const writeAttempt = (await writeToolEntry.handler(
    { file_path: target, content: "overwrite" },
    ctx,
  )) as { result?: false };
  assert.equal(writeAttempt.result, false);

  // Literal unique Edit succeeds with Grep content credit and returns ±4-line snippet in model content.
  const editOut = await editToolEntry.handler(
    {
      file_path: target,
      old_string: "export const uniqueFlag = false;",
      new_string: "export const uniqueFlag = true;",
    },
    ctx,
  );
  assert.equal((editOut as { result?: boolean }).result, undefined);
  const formatted = editToolEntry.formatModelContent?.(editOut);
  assert.ok(typeof formatted === "string" && formatted.includes("Updated snippet:"));
  assert.ok(typeof formatted === "string" && formatted.includes("export const uniqueFlag = true;"));

  // Literal-only stale-read auto-recovery when live in-session file changed elsewhere.
  await writeFile(
    target,
    ["line1-edited-by-linter", "export const uniqueFlag = true;", "line3"].join("\n") + "\n",
    "utf8",
  );
  const staleRecover = await editToolEntry.handler(
    {
      file_path: target,
      old_string: "export const uniqueFlag = true;",
      new_string: "export const uniqueFlag = 42;",
    },
    ctx,
  );
  assert.equal((staleRecover as { result?: boolean }).result, undefined);
  assert.ok((await readFile(target, "utf8")).includes("uniqueFlag = 42;"));
});

test("#8b blocks mutating tools on incomplete repaired arguments and stamps Full output sha256", () => {
  const repairedWrite = markIncompleteRepairedToolInput(
    { file_path: "a.ts", content: "truncated" },
    { rawLength: 1024, closedUnterminatedString: true, closedOpenContainers: 1 },
  );
  const blocked = createIncompleteRepairedMutatingToolInputError("Write", repairedWrite, {
    usedTokens: 4096,
    limitTokens: 4096,
  });
  assert.ok(blocked, "Write must be blocked when hadIncompleteArguments is set");
  assert.match(blocked.message, /4096\/4096 tokens/u);
  assert.match(blocked.message, /smaller incremental Write\/Edit calls/u);

  // Read-only tools are not blocked by the mutating write guard.
  assert.equal(createIncompleteRepairedMutatingToolInputError("Read", repairedWrite), undefined);

  const envelope = formatPersistedOutputEnvelope({
    content: "line\n".repeat(50),
    formatBytes: (n) => `${n} B`,
    originalBytes: 250,
    persistedPath: "/tmp/out.txt",
    previewChars: 80,
    sha256: "deadbeef1234",
    includeReadToolOutputHint: false,
  });
  assert.ok(envelope.includes("Full output sha256: deadbeef1234"));
});

test("#10 provides CJK-aware token estimation, observedServerCeiling parser, and dynamic max_tokens clamping", () => {
  // Pure ASCII matches Orvlet's ESTIMATED_TOKEN_CHAR_DIVISOR (ceil(9 / 3) === 3), while non-ASCII uses 1.5 tokens/char.
  assert.equal(estimateTextTokensCjkAware("abcd12345"), 3);
  const sampleFourCjkChars = String.fromCodePoint(0x4f60, 0x597d, 0x4e16, 0x754c);
  assert.equal(estimateTextTokensCjkAware(sampleFourCjkChars), Math.ceil(4 * 1.5));
  const sampleSixCjkChars = String.fromCodePoint(0x4e2d, 0x6587, 0x6d4b, 0x8bd5, 0x5185, 0x5bb9);
  const cjkMsgTokens = estimateMessageTokens([{ role: "user", content: sampleSixCjkChars }]);
  assert.equal(cjkMsgTokens, Math.ceil(6 * 1.5));

  assert.equal(
    parseObservedServerContextCeiling(
      "This model's maximum context length is 32768 tokens. However, you requested 34000 tokens.",
    ),
    32768,
  );
  assert.equal(
    parseObservedServerContextCeiling("Prompt exceeds the available context size (16384 tokens)"),
    16384,
  );
  assert.equal(parseObservedServerContextCeiling("Runtime configured with max_model_len=65536"), 65536);

  assert.equal(
    clampMaxOutputTokensForWindow({
      requestedMaxTokens: 16384,
      estimatedInputTokens: 28000,
      contextWindow: 131072,
      observedServerCeiling: 32768,
      safetyMarginTokens: 512,
    }),
    4256,
  );

  const stepMax = resolveModelStepMaxOutputTokens({
    baselineMaxOutputTokens: 16384,
    contextWindow: 131072,
    observedServerCeiling: 32768,
    estimatedCurrentUsage: 28000,
    modelContextBudgetStrategy: "preflight-v1",
  });
  assert.ok(stepMax < 4000);
});

test("#11 & #12b validate unclosed compaction snapshots, KV-cache-sharing compaction, fork tool parity, and screenshot-overflow trigger", () => {
  assert.equal(endsInsideTag("<summary>half <state_snap"), true);
  assert.equal(endsInsideTag("<summary>complete</summary>"), false);
  assert.equal(hasUnclosedStateSnapshot("<summary>truncated without close"), true);
  assert.equal(hasUnclosedStateSnapshot("<state_snapshot>partial"), true);
  assert.equal(hasUnclosedStateSnapshot("<analysis>ok</analysis><summary>done</summary>"), false);

  const fakeRuntime = { extractToolCallsFromResult: () => [] } as never;
  assert.throws(
    () =>
      formatCompactSummaryOrThrow(fakeRuntime, {
        text: "<summary>unfinished snapshot",
        finishReason: "length",
      } as never),
    /unclosed XML tag or state snapshot/u,
  );

  const parentTools: ModelToolContract[] = [
    { name: "Read", description: "read", inputSchema: { type: "object" } },
    { name: "Agent", description: "agent", inputSchema: { type: "object" } },
  ];
  const parentMessages = [
    { role: "system" as const, content: "System" },
    { role: "user" as const, content: "Do work" },
  ];
  const compactReq = buildCacheSharingCompactRequest({
    parentMessages,
    parentTools,
    compactPrompt: "Summarize now.",
  });
  assert.deepEqual(compactReq.tools, parentTools);
  assert.deepEqual(compactReq.messages.slice(0, 2), parentMessages);

  // Forked subagent tool declaration byte-parity mode.
  const forked = applyForkPrefix(
    {
      messages: [{ role: "user", content: "child task" }],
      tools: [
        { name: "Read", description: "read", inputSchema: { type: "object" } },
        { name: "ChildOnly", description: "extra", inputSchema: { type: "object" } },
      ],
    },
    { messages: parentMessages, tools: parentTools },
    { history: true, system: true, tools: true, preserveExactParentToolDeclarations: true },
  );
  assert.equal(hasByteIdenticalToolPrefix(parentTools, forked.tools), true);
  assert.equal(forked.tools?.length, parentTools.length);

  // Screenshot-overflow compaction trigger (> 20 tool images).
  const images = Array.from({ length: DEFAULT_AUTOCOMPACT_MAX_TOOL_IMAGES + 1 }, () => ({
    type: "image" as const,
    source: { type: "base64" as const, mediaType: "image/png", data: "AA==" },
  }));
  const messagesWithScreenshots = [
    { role: "user", content: "Inspect screenshots" },
    { role: "assistant", content: "Looking at frames" },
    { role: "tool", content: images },
    { role: "user", content: "Next" },
    { role: "assistant", content: "Continuing" },
  ];
  assert.equal(countActiveToolImages(messagesWithScreenshots), 21);
  const decision = shouldAutoCompact({
    messages: messagesWithScreenshots,
    config: { contextWindow: 200_000 },
  });
  assert.equal(decision.shouldCompact, true);
  assert.equal(decision.reason, "image_overflow");
});
