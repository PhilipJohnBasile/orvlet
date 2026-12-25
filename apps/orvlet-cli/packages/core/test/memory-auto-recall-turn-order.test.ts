// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/memory-auto-recall-turn-order.test.ts
// specs/memory-auto-recall.md, "Commit point": automatic recall adds its reminder, marker event and
// usage only immediately before the user's message joins the history. A turn that fails or is
// stopped before then (an invalid shared-context reference, Stop during the turn's preparation)
// leaves no orphan `relevant_memory` reminder, no marker and no usage; otherwise the reminder sits
// directly before the user's message, after the turn's other preparation.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { MessageHistoryImpl, isRuntimeAttachmentEntry } from "../src/agent/message-history.ts";
import { resolveProjectMemoryRoot } from "../src/memory/project-root.ts";
import { prepareTurnUserInput } from "../src/runtime/methods/turn-command-input.ts";

const MESSAGE = "Can we deploy on Fridays?";

interface Harness {
  memoryRoot: string;
  history: MessageHistoryImpl;
  events: Array<{ type: string }>;
  run(options: Record<string, unknown>, hooks?: { onModelChangeTimeline?: (controller: AbortController) => void }): Promise<unknown>;
  close(): Promise<void>;
}

async function harness(): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-auto-recall-order-"));
  const memoryRoot = resolveProjectMemoryRoot({ cliStorageRoot: join(root, "cli"), workspacePath: join(root, "project") });
  await mkdir(memoryRoot, { recursive: true });
  await writeFile(join(memoryRoot, "friday-freeze.md"), "---\nname: friday-freeze\ndescription: Friday rule\nmetadata:\n  type: feedback\n---\n\nNo deploy on Fridays.\n");
  const history = new MessageHistoryImpl();
  const events: Array<{ type: string }> = [];
  const run: Harness["run"] = async (options, hooks = {}) => {
    const controller = new AbortController();
    const runtime = {
      config: { taskType: "interactive", memory: { enabled: true, autoRecall: true } },
      memoryRoot,
      fileSystemPort: new NodeFileSystemAdapter(),
      knowledgeSearchPort: undefined,
      memoryPinnedContent: undefined,
      workingDirectory: join(root, "project"),
      sessionId: "sess_order",
      logger: undefined,
      messageHistory: history,
      createEvent: (type: string, payload: unknown) => ({ type, payload }),
      appendEvent: async (event: { type: string }) => {
        events.push(event);
      },
      runUserPromptSubmitHooks: async () => ({ additionalContexts: [] }),
      injectHookAdditionalContextIntoMessageHistory: () => {},
      persistPendingModelChangeTimeline: async () => {
        hooks.onModelChangeTimeline?.(controller);
      },
      persistUserPrompt: async () => {},
      injectPluginReferenceReminderFromTurn: async () => {},
      injectComposerContextFromTurn: async () => {},
      now: () => new Date(),
      sessionTitleGenerationAttempted: false,
      turnNumber: 0,
    };
    const frame = { submissionIntent: undefined, shouldRetryTitleGenerationAfterTurn: undefined as boolean | undefined };
    const context = {
      input: MESSAGE,
      displayInput: MESSAGE,
      attachments: [],
      privateShellMessage: false,
      options,
      turnId: "t",
      traceId: "trace",
      turnStartedAtMs: 0,
      targetRunInputID: undefined,
      events: [],
      turnTraceContext: { traceId: "trace", turnId: "t", sessionId: "sess_order" },
      turnAbortSignal: controller.signal,
      startTurnPhase: () => 0,
      completeTurnPhase: () => {},
    };
    return prepareTurnUserInput.call(runtime as never, context as never, frame as never, undefined, "msg_1" as never);
  };
  return { memoryRoot, history, events, run, close: () => rm(root, { recursive: true, force: true }) };
}

function sources(history: MessageHistoryImpl): string[] {
  return history
    .borrowReadOnlyRuntimeEntries()
    .map((entry) => (isRuntimeAttachmentEntry(entry) ? `attachment:${entry.metadata.source}` : `message:${entry.message.role}`));
}

test("a turn that fails before the user's message joins the history leaves no reminder, marker or usage", async () => {
  const h = await harness();
  try {
    await assert.rejects(h.run({ sharedContextRefs: [{ kind: "not_a_shared_context_import" }] }), /invalid shared context reference/u);
    assert.deepEqual(sources(h.history), [], "no orphan relevant_memory reminder");
    assert.deepEqual(h.events, [], "no memory_recalled marker");
    await assert.rejects(stat(join(h.memoryRoot, ".memory-state.json")), "no usage recorded");
  } finally {
    await h.close();
  }
});

test("a turn stopped before the user's message joins the history commits nothing from recall", async () => {
  const h = await harness();
  try {
    await h.run({}, { onModelChangeTimeline: (controller) => controller.abort() });
    assert.equal(sources(h.history).includes("attachment:relevant_memory"), false);
    assert.deepEqual(h.events, []);
    await assert.rejects(stat(join(h.memoryRoot, ".memory-state.json")), "no usage recorded");
  } finally {
    await h.close();
  }
});

test("otherwise the reminder sits directly before the user's message and the recall is recorded", async () => {
  const h = await harness();
  try {
    await h.run({});
    assert.deepEqual(sources(h.history), ["attachment:relevant_memory", "message:user"]);
    assert.deepEqual(h.events.map((event) => event.type), ["memory_recalled"]);
    await stat(join(h.memoryRoot, ".memory-state.json"));
  } finally {
    await h.close();
  }
});
