// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/readFileStateHashAndCompaction.row3320.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  MessageWithParts,
  Model,
  PermissionRuleset,
  SessionEvent,
  SessionId,
} from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { hydrateReadFileStateFromSession } from "../src/agent/read-file-state-hydrator.ts";
import { getAutoCompactOutputReserveTokens } from "../src/compact/policy.ts";
import { AgentRuntime } from "../src/runtime/agent-runtime.ts";
import {
  buildPostCompactFileRestore,
  resolvePostCompactFileRestoreBudget,
} from "../src/runtime/helpers/compact-post-reminders.ts";
import { buildCompactTaskStatusEntries } from "../src/runtime/helpers/compact-task-status.ts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.ts";
import { resolveCompactSummaryMaxOutputTokens } from "../src/runtime/methods/compact-active-model.ts";
import { editToolEntry } from "../src/tool/handlers/edit.ts";
import { readFileForCompactRestore, readToolEntry } from "../src/tool/handlers/read.ts";
import { writeToolEntry } from "../src/tool/handlers/write.ts";
import {
  parseReadFileStateMetadata,
  type PersistedReadFileStateMetadata,
} from "../src/tool/read-file-state-metadata.ts";
import {
  DEFAULT_READ_FILE_STATE_MAX_ENTRIES,
  createReadFileStateMap,
  findEditableReadFileState,
  findLatestReadFileState,
  findReadFileStateEntry,
  getReadFileStateRangeCountForPath,
  hashReadFileStateContent,
  readFileStateContentMatches,
  setReadFileStateEntry,
} from "../src/tool/read-file-state.ts";
import type { ReadFileStateMap, ToolExecutionContext } from "../src/tool/types.ts";

function makeToolContext(
  root: string,
  readFileState: ReadFileStateMap,
  recorded: PersistedReadFileStateMetadata[] = [],
  contextWindow = 200_000,
): ToolExecutionContext {
  return {
    toolCallId: `call-${recorded.length + 1}`,
    traceId: "trace-row3320" as never,
    abortSignal: new AbortController().signal,
    fileSystemPort: new NodeFileSystemAdapter(),
    readFileState,
    workingDirectory: root,
    workspaceRoot: root,
    sessionId: "session-row3320" as never,
    recordReadFileStateMetadata: (metadata) => {
      recorded.push(metadata);
    },
    model: {
      providerId: "fixture",
      modelId: "fixture-model",
      properties: { contextWindow },
      optionSpecs: { maxOutputTokens: { max: 32_000 } },
      options: {},
    } as unknown as Model,
  };
}

function makeSummaryModel(input: {
  contextWindow?: number;
  maxOutputTokens?: number;
  options?: Record<string, unknown>;
  shouldFail?: boolean;
  onRequest?: (request: Parameters<Model["streamText"]>[0]) => void;
} = {}): Model {
  return {
    providerId: "fixture",
    modelId: "compact-model",
    properties: {
      contextWindow: input.contextWindow ?? 200_000,
      inputFormat: { supportsImage: false },
      supportsMidConversationSystem: false,
    },
    optionSpecs: {
      maxOutputTokens: { max: input.maxOutputTokens ?? 64_000 },
    },
    options: input.options ?? {},
    async *streamText(request: Parameters<Model["streamText"]>[0]) {
      input.onRequest?.(request);
      if (input.shouldFail) {
        throw new Error("Synthetic compaction summary failure");
      }
      const summaryText = "<summary>Compacted conversation state cleanly.</summary>";
      yield { type: "text_start", id: "sum" } as const;
      yield { type: "text_delta", id: "sum", text: summaryText } as const;
      yield { type: "text_end", id: "sum" } as const;
      yield {
        type: "finish",
        finishReason: "stop",
        usage: { inputTokens: 128, outputTokens: 48 },
      } as const;
    },
  } as unknown as Model;
}

function seedConversationHistory(internal: AgentRuntimeInternal, count = 6): void {
  const entries = Array.from({ length: count }, (_, idx) => ({
    message: {
      role: idx % 2 === 0 ? ("user" as const) : ("assistant" as const),
      content: `Turn ${idx + 1}: working on row 3320 compaction verification. `.repeat(6),
    },
  }));
  internal.messageHistory.addEntries(entries as never);
}

test("Read, Edit, and Write persist hash-only ReadFileState metadata with monotonic snapshotIndex and skip file_unchanged", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row3320-hash-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  const filePath = join(root, "alpha.ts");
  await writeFile(filePath, "export const value = 1;\n", "utf8");

  const readFileState = createReadFileStateMap();
  const recorded: PersistedReadFileStateMetadata[] = [];
  const ctx = makeToolContext(root, readFileState, recorded);

  // 1. Initial Read persists contentSha256 + contentLength + snapshotIndex and NO raw content
  await readToolEntry.handler({ file_path: "alpha.ts" }, ctx);
  assert.equal(recorded.length, 1);
  const readMeta = recorded[0]!;
  assert.equal(readMeta.contentSha256, hashReadFileStateContent("export const value = 1;\n"));
  assert.equal(readMeta.contentLength, "export const value = 1;\n".length);
  assert.equal(readMeta.snapshotIndex, 1);
  assert.equal("content" in (readMeta as unknown as Record<string, unknown>), false);
  assert.equal(findLatestReadFileState(readFileState, filePath)?.requestedPath, "alpha.ts");

  // 2. Re-reading unchanged file returns file_unchanged and emits NO duplicate metadata snapshot
  const unchanged = await readToolEntry.handler({ file_path: filePath }, ctx);
  assert.deepEqual(unchanged, { type: "file_unchanged", filePath });
  assert.equal(recorded.length, 1);

  // 3. Query read emits NO metadata snapshot
  await readToolEntry.handler({ file_path: filePath, query: "value" }, ctx);
  assert.equal(recorded.length, 1);

  // 4. Edit persists hash-only metadata with strictly increasing snapshotIndex
  await editToolEntry.handler(
    { file_path: filePath, old_string: "value = 1", new_string: "value = 2" },
    ctx,
  );
  assert.equal(recorded.length, 2);
  const editMeta = recorded[1]!;
  assert.equal(editMeta.tool, "Edit");
  assert.equal(editMeta.contentSha256, hashReadFileStateContent("export const value = 2;\n"));
  assert.equal(editMeta.snapshotIndex, 2);
  assert.equal("content" in (editMeta as unknown as Record<string, unknown>), false);

  // 5. Write persists hash-only metadata with strictly increasing snapshotIndex
  await writeToolEntry.handler({ file_path: filePath, content: "export const value = 3;\n" }, ctx);
  assert.equal(recorded.length, 3);
  const writeMeta = recorded[2]!;
  assert.equal(writeMeta.tool, "Write");
  assert.equal(writeMeta.contentSha256, hashReadFileStateContent("export const value = 3;\n"));
  assert.equal(writeMeta.snapshotIndex, 3);
  assert.equal("content" in (writeMeta as unknown as Record<string, unknown>), false);
});

test("legacy raw-content metadata hydrates into hash-only entries (zero DB migration) and validates Edit/Write staleness", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row3320-legacy-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  const filePath = join(root, "legacy.txt");
  const initialContent = "alpha\nbeta\n";
  await writeFile(filePath, initialContent, "utf8");

  const parsed = parseReadFileStateMetadata({
    readFileState: {
      schemaVersion: 1,
      tool: "Read",
      path: filePath,
      content: initialContent,
      offset: undefined,
      limit: undefined,
      isPartialView: false,
      readAtMs: 1_700_000_000_000,
      revisionId: "rev-legacy-1",
      mtimeMs: 1,
      sizeBytes: Buffer.byteLength(initialContent, "utf8"),
    },
  });
  assert.ok(parsed);
  assert.equal(parsed.contentSha256, hashReadFileStateContent(initialContent));
  assert.equal(parsed.contentLength, initialContent.length);
  assert.equal("content" in (parsed as unknown as Record<string, unknown>), false);

  const readFileState = createReadFileStateMap();
  const messages: MessageWithParts[] = [
    {
      info: { id: "msg_legacy", sessionID: "sess", role: "assistant", time: { created: 10 } },
      parts: [
        {
          id: "part_legacy",
          sessionID: "sess",
          messageID: "msg_legacy",
          type: "tool",
          tool: "Read",
          callID: "call_legacy",
          state: {
            status: "completed",
            input: { file_path: "legacy.txt" },
            output: "1\talpha\n2\tbeta",
            metadata: {
              readFileState: {
                schemaVersion: 1,
                tool: "Read",
                path: filePath,
                content: initialContent,
                isPartialView: false,
                readAtMs: 1_700_000_000_000,
                revisionId: "rev-legacy-1",
                mtimeMs: 1,
                sizeBytes: Buffer.byteLength(initialContent, "utf8"),
              },
            },
          },
        },
      ],
    } as unknown as MessageWithParts,
  ];

  const hydration = await hydrateReadFileStateFromSession({
    messages,
    readFileState,
    markRestoredFromSession: true,
  });
  assert.equal(hydration.restoredCount, 1);

  const hydrated = findLatestReadFileState(readFileState, filePath);
  assert.ok(hydrated);
  assert.equal(hydrated.content, undefined, "hydrated entries must not hold raw content in RAM");
  assert.equal(hydrated.contentSha256, hashReadFileStateContent(initialContent));
  assert.equal(hydrated.restoredFromSession, true);
  assert.equal(hydrated.requestedPath, "legacy.txt");

  // Bump mtime without changing bytes -> Edit succeeds via UTF-16LE SHA-256 content match
  const later = new Date(Date.now() + 10_000);
  await utimes(filePath, later, later);
  const ctx = makeToolContext(root, readFileState);
  const editOk = await editToolEntry.handler(
    { file_path: filePath, old_string: "beta", new_string: "gamma" },
    ctx,
  );
  assert.equal((editOk as { result?: boolean }).result, undefined);

  // Now re-hydrate old hash-only state while file on disk has "gamma" (same length!) -> Edit rejects as stale
  const staleState = createReadFileStateMap();
  await hydrateReadFileStateFromSession({ messages, readFileState: staleState });
  const staleFailure = (await editToolEntry.handler(
    { file_path: filePath, old_string: "alpha", new_string: "delta" },
    makeToolContext(root, staleState),
  )) as { result: false; message: string };
  assert.equal(staleFailure.result, false);
  assert.match(staleFailure.message, /changed on disk since your last Read/iu);
});

test("UTF-16LE hashing distinguishes lone surrogates that UTF-8 would collide", () => {
  const loneA = "prefix\uD800suffix";
  const loneB = "prefix\uD801suffix";
  assert.equal(
    Buffer.from(loneA, "utf8").equals(Buffer.from(loneB, "utf8")),
    true,
    "sanity check: UTF-8 collapses both lone surrogates to U+FFFD",
  );
  const hashA = hashReadFileStateContent(loneA);
  const hashB = hashReadFileStateContent(loneB);
  assert.notEqual(hashA, hashB, "UTF-16LE SHA-256 must keep distinct lone surrogates separate");

  const entry = {
    path: "/workspace/surrogate.txt",
    contentSha256: hashA,
    contentLength: loneA.length,
    isPartialView: false,
    readAt: new Date(),
  };
  assert.equal(readFileStateContentMatches(entry, loneA), true);
  assert.equal(readFileStateContentMatches(entry, loneB), false);
});

test("parallel snapshotIndex replays out-of-order tool parts deterministically and skips file_unchanged", async () => {
  const filePath = "/workspace/parallel.ts";
  const hash1 = hashReadFileStateContent("v1\n");
  const hash2 = hashReadFileStateContent("v2\n");
  const messages: MessageWithParts[] = [
    {
      info: { id: "msg_parallel", sessionID: "sess", role: "assistant", time: { created: 100 } },
      parts: [
        // Part 0 completed AFTER part 1 (snapshotIndex 9002 vs 9001)
        {
          id: "part_later",
          sessionID: "sess",
          messageID: "msg_parallel",
          type: "tool",
          tool: "Edit",
          callID: "call_2",
          state: {
            status: "completed",
            input: { file_path: filePath },
            output: "ok",
            metadata: {
              readFileState: {
                schemaVersion: 1,
                tool: "Edit",
                path: filePath,
                contentSha256: hash2,
                contentLength: 3,
                isPartialView: false,
                readAtMs: 1_700_000_000_000,
                revisionId: "rev-2",
                mtimeMs: 200,
                sizeBytes: 3,
                snapshotIndex: 9002,
              },
            },
          },
        },
        {
          id: "part_earlier",
          sessionID: "sess",
          messageID: "msg_parallel",
          type: "tool",
          tool: "Read",
          callID: "call_1",
          state: {
            status: "completed",
            input: { file_path: filePath },
            output: "1\tv1",
            metadata: {
              readFileState: {
                schemaVersion: 1,
                tool: "Read",
                path: filePath,
                contentSha256: hash1,
                contentLength: 3,
                isPartialView: false,
                readAtMs: 1_700_000_000_000,
                revisionId: "rev-1",
                mtimeMs: 100,
                sizeBytes: 3,
                snapshotIndex: 9001,
              },
            },
          },
        },
        // Legacy file_unchanged part should be ignored even with higher snapshotIndex
        {
          id: "part_unchanged",
          sessionID: "sess",
          messageID: "msg_parallel",
          type: "tool",
          tool: "Read",
          callID: "call_3",
          state: {
            status: "completed",
            input: { file_path: filePath },
            output:
              "Wasted call — file unchanged since your last Read. Refer to that earlier tool_result instead.",
            metadata: {
              readFileState: {
                schemaVersion: 1,
                tool: "Read",
                path: filePath,
                contentSha256: hash1,
                contentLength: 3,
                isPartialView: false,
                readAtMs: 1_700_000_000_001,
                revisionId: "rev-1",
                mtimeMs: 100,
                sizeBytes: 3,
                snapshotIndex: 9003,
              },
            },
          },
        },
      ],
    } as unknown as MessageWithParts,
  ];

  const readFileState = createReadFileStateMap();
  setReadFileStateEntry(readFileState, {
    path: "/workspace/MEMORY.md",
    content: "# Memory\n",
    isPartialView: false,
    readAt: new Date(50),
    seededFromContext: true,
  });

  const result = await hydrateReadFileStateFromSession({
    messages,
    readFileState,
    retainContextSeeds: true,
  });
  assert.equal(result.restoredCount, 2);

  const finalEntry = findLatestReadFileState(readFileState, filePath);
  assert.ok(finalEntry);
  assert.equal(finalEntry.contentSha256, hash2, "higher snapshotIndex must win deterministic replay");
  assert.equal(finalEntry.sourceTool, "Edit");
  assert.ok(
    finalEntry.snapshotIndex !== undefined && finalEntry.snapshotIndex < 9000,
    "cross-restart hydration assigns fresh local monotonic snapshotIndex",
  );
  assert.ok(
    findLatestReadFileState(readFileState, "/workspace/MEMORY.md")?.seededFromContext,
    "retainContextSeeds keeps MEMORY.md warm",
  );
});

test("O(1) path/range index enforces bounded LRU cap, preserves context seeds, and replaces legacy custom keys", () => {
  const map = createReadFileStateMap({ maxEntries: 3 });
  setReadFileStateEntry(map, {
    path: "/w/MEMORY.md",
    content: "mem",
    isPartialView: false,
    readAt: new Date(1),
    seededFromContext: true,
  });
  setReadFileStateEntry(map, {
    path: "/w/a.ts",
    content: "a",
    isPartialView: false,
    readAt: new Date(2),
    sourceTool: "Read",
  });
  setReadFileStateEntry(map, {
    path: "/w/b.ts",
    content: "b",
    isPartialView: false,
    readAt: new Date(3),
    sourceTool: "Read",
  });
  // Touch /w/a.ts so /w/b.ts becomes LRU
  assert.equal(findReadFileStateEntry(map, "/w/a.ts", undefined, undefined)?.content, "a");

  setReadFileStateEntry(map, {
    path: "/w/c.ts",
    content: "c",
    isPartialView: false,
    readAt: new Date(4),
    sourceTool: "Read",
  });
  assert.equal(map.size, 3);
  assert.ok(findLatestReadFileState(map, "/w/MEMORY.md"), "seeded MEMORY.md survives non-seeded LRU eviction");
  assert.ok(findLatestReadFileState(map, "/w/a.ts"), "touched entry stays warm");
  assert.equal(findLatestReadFileState(map, "/w/b.ts"), undefined, "LRU entry evicted");
  assert.ok(findLatestReadFileState(map, "/w/c.ts"));

  // Plain Map with custom key + multiple ranges + Edit replacement
  const plain: ReadFileStateMap = new Map();
  plain.set("/w/custom.ts:1:all", {
    path: "/w/custom.ts",
    content: "old",
    offset: 1,
    limit: undefined,
    isPartialView: false,
    readAt: new Date(10),
    sourceTool: "Read",
  });
  setReadFileStateEntry(plain, {
    path: "/w/custom.ts",
    content: "slice",
    offset: 10,
    limit: 5,
    isPartialView: true,
    readAt: new Date(11),
    sourceTool: "Read",
  });
  assert.equal(getReadFileStateRangeCountForPath(plain, "/w/custom.ts"), 2);

  setReadFileStateEntry(plain, {
    path: "/w/custom.ts",
    content: "edited",
    offset: undefined,
    limit: undefined,
    isPartialView: false,
    readAt: new Date(12),
    sourceTool: "Edit",
  });
  assert.equal(getReadFileStateRangeCountForPath(plain, "/w/custom.ts"), 1);
  assert.equal(plain.has("/w/custom.ts:1:all"), false, "custom primary key is purged on Edit");
  assert.equal(findEditableReadFileState(plain, "/w/custom.ts")?.content, "edited");

  // Default 512 LRU cap prevents unbounded RAM growth in long sessions
  const large = createReadFileStateMap();
  for (let i = 0; i < DEFAULT_READ_FILE_STATE_MAX_ENTRIES + 88; i += 1) {
    setReadFileStateEntry(large, {
      path: `/w/file-${i}.ts`,
      contentSha256: hashReadFileStateContent(`body-${i}`),
      contentLength: 8,
      isPartialView: false,
      readAt: new Date(1_000 + i),
      sourceTool: "Read",
    });
  }
  assert.equal(large.size, DEFAULT_READ_FILE_STATE_MAX_ENTRIES);
  assert.equal(findLatestReadFileState(large, "/w/file-0.ts"), undefined);
  assert.ok(findLatestReadFileState(large, `/w/file-${DEFAULT_READ_FILE_STATE_MAX_ENTRIES + 87}.ts`));
});

test("post-compact restore re-reads fresh disk content, updates ReadFileState in place, refreshes MEMORY.md, and enforces security guards", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row3320-compact-")));
  const outsideDir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row3320-outside-")));
  const memoryRoot = join(root, ".memory-store");
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });
  await mkdir(memoryRoot, { recursive: true });

  const liveFile = join(root, "live.ts");
  const deletedFile = join(root, "deleted.ts");
  const binaryFile = join(root, "data.txt");
  const symlinkLeaf = join(root, "link-leaf.ts");
  const symlinkTarget = join(root, "real-target.ts");
  const outsideTarget = join(outsideDir, "secret-outside.txt");
  const escapeLink = join(root, "escape-link.ts");
  const deniedByRelFile = join(root, "restricted-notes.txt");
  const deniedByCanonFile = join(root, "canonical-denied.txt");
  const envSecretFile = join(root, ".env");
  const memoryIndexFile = join(memoryRoot, "MEMORY.md");

  await writeFile(liveFile, "export const version = 'STALE_V1';\n", "utf8");
  await writeFile(deletedFile, "will be deleted\n", "utf8");
  await writeFile(binaryFile, "plain before compaction\n", "utf8");
  await writeFile(symlinkTarget, "symlink target text\n", "utf8");
  await symlink(symlinkTarget, symlinkLeaf);
  await writeFile(outsideTarget, "OUTSIDE_WORKSPACE_SECRET\n", "utf8");
  await symlink(outsideTarget, escapeLink);
  await writeFile(deniedByRelFile, "DENIED_BY_REQUESTED_PATH\n", "utf8");
  await writeFile(deniedByCanonFile, "DENIED_BY_CANONICAL_PATH\n", "utf8");
  await writeFile(envSecretFile, "API_KEY=TOP_SECRET_12345\n", "utf8");
  await writeFile(memoryIndexFile, "# Project Memory\n- Initial memory entry\n", "utf8");

  const projectRules: PermissionRuleset = {
    version: 1,
    deny: [
      { toolName: "Read", ruleContent: "restricted-notes.txt" },
      { toolName: "Read", ruleContent: deniedByCanonFile },
    ],
  };

  const storedEvents: SessionEvent[] = [];
  const runtime = new AgentRuntime(
    "sess-row3320-compact" as SessionId,
    {
      mcp: { enabled: false },
      promptProfile: "full",
      workingDirectory: root,
      workspaceRoot: root,
    } as never,
    {
      fileSystemPort: new NodeFileSystemAdapter(),
      eventStore: {
        append: async (event: SessionEvent) => {
          storedEvents.push(event);
          return event;
        },
      } as never,
      sessionStore: {
        getSession: async () => ({ id: "sess-row3320-compact", projectID: "proj-row3320" }),
        getProjectPermission: async () => projectRules,
        listMessages: async () => [],
      } as never,
    },
  );
  t.after(() => runtime.beginShutdown());
  const internal = runtime as unknown as AgentRuntimeInternal;
  internal.memoryRoot = memoryRoot;
  const sharedReadFileState = internal.readFileState;

  // Populate live ReadFileState with all candidate files (limit tests budget by bumping recency of all)
  const candidates: Array<{ path: string; requestedPath?: string; content: string; time: number }> = [
    { path: liveFile, requestedPath: "live.ts", content: "export const version = 'STALE_V1';\n", time: 9_000 },
    { path: deletedFile, content: "will be deleted\n", time: 8_500 },
    { path: binaryFile, content: "plain before compaction\n", time: 8_400 },
    { path: symlinkLeaf, content: "symlink target text\n", time: 8_300 },
    { path: escapeLink, content: "OUTSIDE_WORKSPACE_SECRET\n", time: 8_200 },
    { path: deniedByRelFile, requestedPath: "restricted-notes.txt", content: "DENIED_BY_REQUESTED_PATH\n", time: 8_100 },
    { path: deniedByCanonFile, content: "DENIED_BY_CANONICAL_PATH\n", time: 8_000 },
    { path: envSecretFile, requestedPath: ".env", content: "API_KEY=TOP_SECRET_12345\n", time: 7_900 },
  ];
  for (const item of candidates) {
    setReadFileStateEntry(sharedReadFileState, {
      path: item.path,
      ...(item.requestedPath ? { requestedPath: item.requestedPath } : {}),
      content: item.content,
      isPartialView: false,
      readAt: new Date(item.time),
      mtimeMs: item.time,
      sourceTool: "Read",
    });
  }

  // External disk mutations BEFORE compaction:
  await writeFile(liveFile, "export const version = 'FRESH_V2';\n", "utf8");
  await unlink(deletedFile);
  await writeFile(binaryFile, Buffer.from([0x00, 0x01, 0x02, 0x03, 0x00]));
  await writeFile(memoryIndexFile, "# Project Memory\n- Freshly updated memory entry\n", "utf8");

  // Also test readFileForCompactRestore directly against every refused target so none slip past maxFiles=5
  const fsPort = new NodeFileSystemAdapter();
  const symlinkRes = await readFileForCompactRestore({
    filePath: symlinkLeaf,
    fileSystemPort: fsPort,
    workingDirectory: root,
    workspaceRoot: root,
  });
  assert.deepEqual(symlinkRes, { type: "skipped" }, "O_NOFOLLOW refuses leaf symlinks");

  const binaryRes = await readFileForCompactRestore({
    filePath: binaryFile,
    fileSystemPort: fsPort,
    workingDirectory: root,
    workspaceRoot: root,
  });
  assert.deepEqual(binaryRes, { type: "skipped" }, "binary files are cleanly skipped");

  const deletedRes = await readFileForCompactRestore({
    filePath: deletedFile,
    fileSystemPort: fsPort,
    workingDirectory: root,
    workspaceRoot: root,
  });
  assert.deepEqual(deletedRes, { type: "skipped" }, "deleted files are cleanly skipped");

  // Register running background tasks so compaction re-announces them too
  internal.runtimeTaskRegistry.register({
    taskId: "agent-bg-1",
    type: "local_agent",
    status: "running",
    description: "Audit <security> module",
    startedAt: new Date(Date.now() - 5_000),
    branchGeneration: internal.branchGeneration,
  });
  internal.runtimeTaskRegistry.register({
    taskId: "bash-bg-1",
    type: "local_bash",
    status: "running",
    isBackgrounded: true,
    description: "Run watcher",
    outputFile: join(root, "watcher.log"),
    startedAt: new Date(Date.now() - 4_000),
    branchGeneration: internal.branchGeneration,
  });

  seedConversationHistory(internal);

  // First check: failed compaction MUST leave live ReadFileState completely untouched
  const beforeFailSize = sharedReadFileState.size;
  await assert.rejects(
    internal.compactActiveConversation(undefined, internal.rootTraceContext, [], {
      model: makeSummaryModel({ shouldFail: true }),
    }),
  );
  assert.equal(internal.readFileState, sharedReadFileState);
  assert.equal(sharedReadFileState.size, beforeFailSize);

  // Run real compaction with all candidates (verify liveFile + denied files by narrowing to top 5)
  sharedReadFileState.clear();
  for (const item of [
    candidates[0]!, // liveFile
    candidates[3]!, // symlinkLeaf
    candidates[5]!, // deniedByRelFile (restricted-notes.txt)
    candidates[6]!, // deniedByCanonFile
    candidates[7]!, // envSecretFile (.env)
  ]) {
    setReadFileStateEntry(sharedReadFileState, {
      path: item.path,
      ...(item.requestedPath ? { requestedPath: item.requestedPath } : {}),
      content: item.content,
      isPartialView: false,
      readAt: new Date(item.time),
      mtimeMs: item.time,
      sourceTool: "Read",
    });
  }

  const events: SessionEvent[] = [];
  const result = await internal.compactActiveConversation(
    undefined,
    internal.rootTraceContext,
    events,
    { model: makeSummaryModel({ contextWindow: 200_000 }) },
  );
  assert.equal(result.outcome, "compacted");

  const serializedEntries = JSON.stringify(result.entries);
  // Fresh disk content injected; stale cached text never injected
  assert.match(serializedEntries, /FRESH_V2/u);
  assert.doesNotMatch(serializedEntries, /STALE_V1/u);
  // Refused files never leak
  assert.doesNotMatch(serializedEntries, /symlink target text/u);
  assert.doesNotMatch(serializedEntries, /DENIED_BY_REQUESTED_PATH/u);
  assert.doesNotMatch(serializedEntries, /DENIED_BY_CANONICAL_PATH/u);
  assert.doesNotMatch(serializedEntries, /TOP_SECRET_12345/u);
  // Running background tasks re-announced with escaped markup
  assert.match(serializedEntries, /agent-bg-1/u);
  assert.match(serializedEntries, /Audit &lt;security&gt; module/u);
  assert.match(serializedEntries, /bash-bg-1/u);

  // Shared live ReadFileState map updated in place with liveFile + fresh MEMORY.md only
  assert.equal(internal.readFileState, sharedReadFileState);
  assert.equal(sharedReadFileState.size, 2);
  const restoredLive = findLatestReadFileState(sharedReadFileState, liveFile);
  assert.ok(restoredLive);
  assert.equal(restoredLive.content, "export const version = 'FRESH_V2';\n");
  assert.equal(restoredLive.requestedPath, "live.ts");

  const restoredMemory = findLatestReadFileState(sharedReadFileState, memoryIndexFile);
  assert.ok(restoredMemory);
  assert.equal(restoredMemory.seededFromContext, true);
  assert.match(restoredMemory.content ?? "", /Freshly updated memory entry/u);

  // Immediately after compaction: Read returns file_unchanged and Edit succeeds without re-read
  const toolCtx = makeToolContext(root, sharedReadFileState);
  const postRead = await readToolEntry.handler({ file_path: liveFile }, toolCtx);
  assert.deepEqual(postRead, { type: "file_unchanged", filePath: liveFile });
  const postEdit = await editToolEntry.handler(
    { file_path: liveFile, old_string: "FRESH_V2", new_string: "EDITED_V3" },
    toolCtx,
  );
  assert.equal((postEdit as { result?: boolean }).result, undefined);

  // Also verify symlink escape outside workspace & symlinked MEMORY.md are cleanly refused on compaction
  await unlink(memoryIndexFile);
  await symlink(outsideTarget, memoryIndexFile);
  sharedReadFileState.clear();
  setReadFileStateEntry(sharedReadFileState, {
    path: escapeLink,
    requestedPath: "escape-link.ts",
    content: "OUTSIDE_WORKSPACE_SECRET\n",
    isPartialView: false,
    readAt: new Date(9_500),
    mtimeMs: 9_500,
    sourceTool: "Read",
  });
  seedConversationHistory(internal);
  const escapeCompact = await internal.compactActiveConversation(
    undefined,
    internal.rootTraceContext,
    [],
    { model: makeSummaryModel({ contextWindow: 200_000 }) },
  );
  assert.equal(escapeCompact.outcome, "compacted");
  assert.doesNotMatch(JSON.stringify(escapeCompact.entries), /OUTSIDE_WORKSPACE_SECRET/u);
  assert.equal(findLatestReadFileState(sharedReadFileState, escapeLink), undefined);
  assert.equal(findLatestReadFileState(sharedReadFileState, memoryIndexFile), undefined);
});

test("post-compact restore enforces oversized and small-window partial-view budgets", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row3320-budget-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  const bigFile = join(root, "big.ts");
  const overTokenBody = "const line = '0123456789abcdef';\n".repeat(400);
  await writeFile(bigFile, overTokenBody, "utf8");

  assert.deepEqual(resolvePostCompactFileRestoreBudget(8_192), {
    maxFiles: 2,
    maxFileTokens: 0,
    maxTotalTokens: 1_000,
  });
  assert.deepEqual(resolvePostCompactFileRestoreBudget(32_768), {
    maxFiles: 3,
    maxFileTokens: 1_500,
    maxTotalTokens: 3_000,
  });
  assert.deepEqual(resolvePostCompactFileRestoreBudget(200_000), {
    maxFiles: 5,
    maxFileTokens: 5_000,
    maxTotalTokens: 50_000,
  });

  // 1. too_large emits ref-only note and NO ReadFileState entry
  const readFileState = createReadFileStateMap();
  setReadFileStateEntry(readFileState, {
    path: "/w/huge.bin.txt",
    content: "small",
    isPartialView: false,
    readAt: new Date(100),
    sourceTool: "Read",
  });
  const tooLargeRestore = await buildPostCompactFileRestore({
    contextWindow: 200_000,
    readFileState,
    readFiles: async () => [{ type: "too_large" }],
  });
  assert.equal(tooLargeRestore.entries.length, 1);
  assert.match(tooLargeRestore.entries[0]!.content, /exceeded the carry-over budget/u);
  assert.equal(tooLargeRestore.readFileStateEntries.length, 0);

  // 2. Small-window <= 16K ref-only mode records isPartialView=true so Edit refuses until full Read
  const smallState = createReadFileStateMap();
  setReadFileStateEntry(smallState, {
    path: bigFile,
    content: overTokenBody,
    isPartialView: false,
    readAt: new Date(200),
    sourceTool: "Read",
  });
  const fsPort = new NodeFileSystemAdapter();
  const smallRestore = await buildPostCompactFileRestore({
    contextWindow: 8_192,
    readFileState: smallState,
    readFiles: async (paths) =>
      Promise.all(
        paths.map((filePath) =>
          readFileForCompactRestore({
            contextWindow: 8_192,
            filePath,
            fileSystemPort: fsPort,
            workingDirectory: root,
            workspaceRoot: root,
          }),
        ),
      ),
  });
  assert.equal(smallRestore.entries.length, 1);
  assert.match(smallRestore.entries[0]!.content, /exceeded the carry-over budget/u);
  assert.equal(smallRestore.readFileStateEntries.length, 1);
  assert.equal(smallRestore.readFileStateEntries[0]!.isPartialView, true);

  const postCompactState = createReadFileStateMap();
  setReadFileStateEntry(postCompactState, smallRestore.readFileStateEntries[0]!);
  const editBlocked = (await editToolEntry.handler(
    { file_path: bigFile, old_string: "0123456789abcdef", new_string: "changed" },
    makeToolContext(root, postCompactState, [], 8_192),
  )) as { result: false; message: string };
  assert.equal(editBlocked.result, false);
  assert.match(editBlocked.message, /partial|Read/iu);
});

test("compact-task-status filters generations/windows, orders agents before shells, and sanitizes control/invisible/surrogate text", () => {
  const now = new Date(100_000);
  const emojiOverflow = `${"a".repeat(199)}😀tail`; // surrogate pair starts at index 199 (split boundary at 200!)
  const entries = buildCompactTaskStatusEntries({
    branchGeneration: 3,
    now,
    canContinueAgent: true,
    canReadOutputFile: true,
    tasks: [
      {
        taskId: "shell-1",
        type: "local_bash",
        status: "running",
        isBackgrounded: true,
        description: emojiOverflow,
        command: "npm\u001b[31m run\u200B\u202E dev\n--watch",
        outputFile: "/tmp/out<1>.log",
        startedAt: new Date(50_000),
        branchGeneration: 3,
      },
      {
        taskId: "shell-fg",
        type: "local_bash",
        status: "running",
        isBackgrounded: false,
        description: "Foreground shell must be ignored",
        startedAt: new Date(50_000),
        branchGeneration: 3,
      },
      {
        taskId: "agent-old-gen",
        type: "local_agent",
        status: "running",
        description: "Stale branch generation",
        startedAt: new Date(50_000),
        branchGeneration: 2,
      },
      {
        taskId: "agent-running",
        type: "local_agent",
        status: "running",
        description: "Review <PR> & tests\u202E",
        startedAt: new Date(60_000),
        branchGeneration: 3,
      },
      {
        taskId: "agent-recent-done",
        type: "local_agent",
        status: "completed",
        description: "Finished 10s ago",
        startedAt: new Date(60_000),
        completedAt: new Date(90_000),
        branchGeneration: 3,
      },
      {
        taskId: "agent-recent-stopped",
        type: "local_agent",
        status: "killed",
        description: "Stopped 5s ago",
        startedAt: new Date(60_000),
        completedAt: new Date(95_000),
        branchGeneration: 3,
      },
      {
        taskId: "agent-expired",
        type: "local_agent",
        status: "completed",
        description: "Finished 30s ago (expired)",
        startedAt: new Date(10_000),
        completedAt: new Date(70_000), // exactly 30_000ms ago -> omitted
        branchGeneration: 3,
      },
    ],
  });

  assert.equal(entries.length, 4);
  assert.ok(entries.every((entry) => entry.metadata?.source === "task_status"));
  // Agents come first, shells last
  assert.match(entries[0]!.content, /agent-running/u);
  assert.match(entries[0]!.content, /Review &lt;PR&gt; &amp; tests/u);
  assert.doesNotMatch(entries[0]!.content, /\u202E/u);
  assert.match(entries[0]!.content, /SendMessage/u);

  assert.match(entries[1]!.content, /agent-recent-done/u);
  assert.match(entries[1]!.content, /SendMessage/u);

  assert.match(entries[2]!.content, /agent-recent-stopped/u);
  assert.match(entries[2]!.content, /was stopped/u);

  assert.match(entries[3]!.content, /shell-1/u);
  assert.doesNotMatch(entries[3]!.content, /[\uD800-\uDBFF]\u2026/u, "truncation must not leave a lone high surrogate");
  assert.doesNotMatch(entries[3]!.content, /\u200B|\u202E/u);
  assert.match(entries[3]!.content, /\/tmp\/out&lt;1&gt;\.log/u);

  // Without SendMessage / Read+Bash, continuation hints are omitted
  const restricted = buildCompactTaskStatusEntries({
    branchGeneration: 3,
    now,
    canContinueAgent: false,
    canReadOutputFile: false,
    tasks: [
      {
        taskId: "agent-1",
        type: "local_agent",
        status: "running",
        description: "Worker",
        startedAt: new Date(60_000),
        branchGeneration: 3,
      },
      {
        taskId: "shell-2",
        type: "local_bash",
        status: "running",
        isBackgrounded: true,
        description: "Server",
        outputFile: "/tmp/server.log",
        startedAt: new Date(60_000),
        branchGeneration: 3,
      },
    ],
  });
  assert.equal(restricted.length, 2);
  assert.doesNotMatch(restricted[0]!.content, /SendMessage/u);
  assert.doesNotMatch(restricted[1]!.content, /\/tmp\/server\.log/u);
});

test("dynamic summary output reserve scales with context window and reasoning headroom while preserving small-window caps", async (t) => {
  // Small windows stay strictly <= floor(contextWindow / 4) even with reasoning enabled
  assert.equal(getAutoCompactOutputReserveTokens({ contextWindow: 8_192, reasoningActive: true }), 2_048);
  assert.equal(getAutoCompactOutputReserveTokens({ contextWindow: 16_384, reasoningActive: true }), 4_096);
  assert.equal(
    getAutoCompactOutputReserveTokens({
      contextWindow: 32_768,
      reasoningActive: true,
      reasoningHeadroomTokens: 12_000,
    }),
    8_192,
  );

  // Standard 128K / 200K / 256K defaults stay at 21,000 when reasoning is off
  assert.equal(getAutoCompactOutputReserveTokens({ contextWindow: 128_000 }), 21_000);
  assert.equal(getAutoCompactOutputReserveTokens({ contextWindow: 200_000 }), 21_000);
  assert.equal(getAutoCompactOutputReserveTokens({ contextWindow: 256_000 }), 21_000);

  // Active reasoning adds headroom above 32K
  assert.equal(
    getAutoCompactOutputReserveTokens({ contextWindow: 200_000, reasoningActive: true }),
    25_000,
  );

  // Large windows (> 262.5K) scale dynamically at 8%, clamped by maxOutputTokens
  assert.equal(getAutoCompactOutputReserveTokens({ contextWindow: 400_000 }), 32_000);
  assert.equal(
    getAutoCompactOutputReserveTokens({ contextWindow: 1_000_000, maxOutputTokens: 128_000 }),
    80_000,
  );
  assert.equal(
    getAutoCompactOutputReserveTokens({ contextWindow: 1_000_000, maxOutputTokens: 32_768 }),
    32_768,
  );

  // Runtime resolver + end-to-end compactActiveConversation request exceeds legacy 20,000 cap
  const observedMaxOutputTokens: number[] = [];
  const largeReasoningModel = makeSummaryModel({
    contextWindow: 400_000,
    maxOutputTokens: 64_000,
    options: { reasoningLevel: "high" },
    onRequest: (req) => {
      if (req.options?.maxOutputTokens !== undefined) {
        observedMaxOutputTokens.push(req.options.maxOutputTokens);
      }
    },
  });

  const runtime = new AgentRuntime(
    "sess-row3320-reserve" as SessionId,
    { mcp: { enabled: false }, promptProfile: "full", workingDirectory: "/workspace" } as never,
    { eventStore: { append: async (e: SessionEvent) => e } as never },
  );
  t.after(() => runtime.beginShutdown());
  const internal = runtime as unknown as AgentRuntimeInternal;
  assert.equal(resolveCompactSummaryMaxOutputTokens(internal, largeReasoningModel), 36_000);

  seedConversationHistory(internal);
  const res = await internal.compactActiveConversation(
    undefined,
    internal.rootTraceContext,
    [],
    { model: largeReasoningModel },
  );
  assert.equal(res.outcome, "compacted");
  assert.deepEqual(observedMaxOutputTokens, [36_000]);
});
