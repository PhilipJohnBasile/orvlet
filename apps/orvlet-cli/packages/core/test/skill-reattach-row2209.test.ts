// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/skill-reattach-row2209.test.ts
// specs/skill-reattach-after-compaction.md (row 2209): loaded skill bodies return after a compaction,
// bounded, once per skill, without skills that were turned off, outside the stored transcript.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  getCurrentModelInvocationContext,
  InMemorySessionEventStore,
  type Model,
  type ModelRequest,
  type ModelTextResult,
  type SessionEvent,
  type SessionId,
  type SkillMetadata,
} from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { NodeSkillAdapter } from "../../adapters/src/skills/index.ts";
import { SqliteSessionStore } from "../../adapters/src/storage/session-store.ts";
import { AgentRuntime } from "../src/runtime/agent-runtime.ts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.ts";
import {
  flushLoadedSkillWrites,
  markSkillReattachPending,
  recordLoadedSkill,
  restoreLoadedSkills,
  SKILL_REATTACH_PER_SKILL_TOKENS,
  SKILL_REATTACH_TOTAL_TOKENS,
  takeSkillReattachEntry,
} from "../src/runtime/skill-reattach.ts";

const RESTORED = "restored after the conversation was summarized";
const skill = (name: string) => ({ name, qualifiedName: undefined }) as unknown as SkillMetadata;

test("bodies are deduplicated, newest first, bounded, and skills no longer in the catalog are left out", () => {
  const runtime = {};
  recordLoadedSkill(runtime, { name: "alpha", path: "/skills/alpha/SKILL.md", content: "alpha v1" });
  recordLoadedSkill(runtime, { name: "beta", content: "beta body" });
  recordLoadedSkill(runtime, { name: "gone", content: "gone body" });
  recordLoadedSkill(runtime, { name: "alpha", path: "/skills/alpha/SKILL.md", content: "alpha v2" });
  assert.equal(takeSkillReattachEntry(runtime, [skill("alpha")]), undefined, "nothing is restored before a compaction");
  markSkillReattachPending(runtime);
  const text = takeSkillReattachEntry(runtime, [skill("alpha"), skill("beta")])!.content;
  assert.equal(text.match(/<skill_content name="alpha">/gu)?.length, 1);
  assert.match(text, /alpha v2/u);
  assert.doesNotMatch(text, /alpha v1|gone body/u, "the old body and the turned-off skill are not restored");
  assert.ok(text.indexOf("beta body") < text.indexOf("alpha v2"), "the reloaded skill is the most recent");
  assert.equal(takeSkillReattachEntry(runtime, [skill("alpha")]), undefined, "the entry is taken once per compaction");
});

test("one body is cut to its budget with a pointer to the file; the total is bounded", () => {
  const runtime = {};
  const big = "x".repeat(SKILL_REATTACH_PER_SKILL_TOKENS * 40);
  for (let index = 0; index < 8; index++) recordLoadedSkill(runtime, { name: `big-${index}`, path: `/s/big-${index}/SKILL.md`, content: big });
  markSkillReattachPending(runtime);
  const text = takeSkillReattachEntry(runtime, undefined)!.content;
  assert.match(text, /\[Skill truncated to fit the budget after compaction; full file: \/s\/big-7\/SKILL\.md\]/u);
  assert.ok(text.length < SKILL_REATTACH_TOTAL_TOKENS * 6, "all bodies together stay within the total budget");
  assert.match(text, /Not restored \(budget\): .*big-0 \(file: \/s\/big-0\/SKILL\.md\)/u, "the oldest skills are named, not attached");
  assert.equal(text.match(/<skill_content/gu)?.length, 5);
});

async function harness(t: TestContext) {
  const temporary = await mkdtemp(join(tmpdir(), "orvlet-skill-reattach-"));
  const workspace = await realpath(temporary);
  t.after(() => rm(temporary, { recursive: true, force: true }));
  for (const name of ["careful", "other"]) {
    await mkdir(join(workspace, ".agents", "skills", name), { recursive: true });
    await writeFile(
      join(workspace, ".agents", "skills", name, "SKILL.md"),
      `---\nname: ${name}\ndescription: Work ${name}.\n---\n\nRULE-${name.toUpperCase()}: check twice.\n`,
    );
  }
  const requests: string[] = [];
  const events: SessionEvent[] = [];
  const store = new InMemorySessionEventStore();
  const originalAppend = store.append.bind(store);
  store.append = (async (event: SessionEvent) => {
    events.push(event);
    return originalAppend(event as never);
  }) as never;
  let loads = ["careful", "other"];
  const respond = (request: ModelRequest): ModelTextResult => {
    const text = JSON.stringify(request.messages);
    if (getCurrentModelInvocationContext()?.modelCall?.operation === "context_compaction" || text.includes("CRITICAL: Respond with TEXT ONLY")) {
      return { text: "The user asked to work carefully.", finishReason: "stop", usage: { inputTokens: 5, outputTokens: 5 } };
    }
    requests.push(text);
    const next = loads.shift();
    if (next && !text.includes(`skill-${next}`)) {
      return { text: "", finishReason: "tool_calls", usage: { inputTokens: 5, outputTokens: 1 }, toolCalls: [{ id: `skill-${next}`, name: "Skill", input: { skill: next } }] };
    }
    return { text: "Done.", finishReason: "stop", usage: { inputTokens: 5, outputTokens: 1 } };
  };
  const model = {
    providerId: "fixture",
    modelId: "reattach",
    options: {},
    promptProfile: "full",
    properties: { contextWindow: 131072, supportsToolCall: true, supportsMidConversationSystem: true, inputFormat: { supportsImage: false }, outputFormat: {} },
    optionSpecs: { maxOutputTokens: { max: 2048 } },
    bind: () => model,
    async generateText(request: ModelRequest) {
      return respond(request);
    },
    async *streamText(request: ModelRequest) {
      const result = respond(request);
      for (const toolCall of result.toolCalls ?? []) yield { type: "tool_call", toolCall };
      if (result.text) {
        yield { type: "text_start", id: "t" };
        yield { type: "text_delta", id: "t", text: result.text };
        yield { type: "text_end", id: "t" };
      }
      yield { type: "finish", finishReason: result.finishReason, usage: result.usage };
    },
  } as unknown as Model;
  const runtime = new AgentRuntime(
    `skill-reattach-${Math.random().toString(36).slice(2)}` as SessionId,
    { mcp: { enabled: false }, workingDirectory: workspace, promptProfile: "full", modelSelection: { providerId: "fixture", modelId: "reattach" }, modelStreaming: "off", streamingToolExecution: "off", mode: "full" } as never,
    {
      eventStore: store,
      modelFactory: () => model,
      fileSystemPort: new NodeFileSystemAdapter(),
      skillPort: new NodeSkillAdapter({ homeDirectory: join(workspace, "home") }),
      permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "fixture" }) },
    },
  );
  t.after(() => runtime.beginShutdown());
  const internal = runtime as unknown as AgentRuntimeInternal;
  return { runtime, internal, model, workspace, requests, events, loadMore: (...names: string[]) => (loads = names) };
}

test("after a compaction the next request carries the loaded skills once, outside the stored transcript", { timeout: 60_000 }, async (t) => {
  const f = await harness(t);
  await f.runtime.executeTurn("Please use the careful skill, then the other one.");
  await f.runtime.executeTurn("Thanks. Tell me one more thing.");
  await f.runtime.executeTurn("And one more thing.");
  const compacted = await f.internal.compactActiveConversation(undefined, f.internal.rootTraceContext, [], { model: f.model });
  assert.equal(compacted.outcome, "compacted");
  f.requests.length = 0;
  await f.runtime.executeTurn("Continue.");
  const first = f.requests[0]!;
  assert.match(first, /RULE-CAREFUL/u);
  assert.match(first, /RULE-OTHER/u);
  assert.equal(first.match(/restored after the conversation was summarized/gu)?.length, 1, "restored once");
  assert.ok(first.indexOf("The user asked to work carefully.") < first.indexOf(RESTORED), "after the summary");
  assert.equal(JSON.stringify(f.events).includes(RESTORED), false, "never stored in the session transcript");
});

test("a skill turned off before the compaction is not restored", { timeout: 60_000 }, async (t) => {
  const f = await harness(t);
  await f.runtime.executeTurn("Please use the careful skill, then the other one.");
  await f.runtime.executeTurn("Another message.");
  await f.runtime.executeTurn("Yet another message.");
  await rm(join(f.workspace, ".agents", "skills", "other"), { recursive: true });
  const compacted = await f.internal.compactActiveConversation(undefined, f.internal.rootTraceContext, [], { model: f.model });
  assert.equal(compacted.outcome, "compacted");
  f.requests.length = 0;
  await f.runtime.executeTurn("Continue.");
  assert.match(f.requests[0]!, /RULE-CAREFUL/u);
  assert.doesNotMatch(f.requests[0]!, /RULE-OTHER/u, "the turned-off skill is not restored");
});

function fakeEntryStore() {
  const byId = new Map<string, { id: string; type: string; data: unknown }>();
  const store = {
    saveSessionEntry: async (entry: { id: string; type: string; data: unknown }) => {
      byId.set(entry.id, structuredClone(entry));
    },
    sessionEntries: async (input: { type?: string }) =>
      [...byId.values()].filter((entry) => !input.type || entry.type === input.type),
  };
  const host = (sessionId: string) => ({ sessionId: sessionId as SessionId, sessionStore: store });
  return { byId, host };
}

test("records and a pending compaction survive into a new runtime over the same session store", async () => {
  const { byId, host } = fakeEntryStore();
  const first = host("session-1");
  recordLoadedSkill(first, { name: "alpha", content: "alpha body" });
  recordLoadedSkill(first, { name: "beta", content: "beta body" });
  markSkillReattachPending(first);
  await flushLoadedSkillWrites(first);
  assert.equal([...byId.values()].filter((entry) => entry.type === "runtime/loaded_skills").length, 1);

  const reopened = host("session-1");
  await restoreLoadedSkills(reopened);
  const text = takeSkillReattachEntry(reopened, undefined)!.content;
  assert.match(text, /alpha body/u);
  assert.match(text, /beta body/u);
  assert.equal(takeSkillReattachEntry(reopened, undefined), undefined, "the pending flag is consumed once");
});

test("records restored without a pending compaction serve the next compaction in the new process", async () => {
  const { host } = fakeEntryStore();
  const first = host("session-2");
  recordLoadedSkill(first, { name: "alpha", content: "alpha body" });
  await flushLoadedSkillWrites(first);

  const reopened = host("session-2");
  await restoreLoadedSkills(reopened);
  assert.equal(takeSkillReattachEntry(reopened, undefined), undefined, "nothing pending yet");
  markSkillReattachPending(reopened);
  assert.match(takeSkillReattachEntry(reopened, undefined)!.content, /alpha body/u);
});

test("a persisted oversized body is capped and still restores with its truncation pointer", async () => {
  const { byId, host } = fakeEntryStore();
  const first = host("session-3");
  recordLoadedSkill(first, { name: "big", path: "/s/big/SKILL.md", content: "y".repeat(200_000) });
  await flushLoadedSkillWrites(first);
  const stored = [...byId.values()][0]!.data as { skills: Array<{ content: string }> };
  assert.ok(stored.skills[0]!.content.length <= (SKILL_REATTACH_PER_SKILL_TOKENS + 1) * 3, "the stored body is capped");

  const reopened = host("session-3");
  await restoreLoadedSkills(reopened);
  markSkillReattachPending(reopened);
  assert.match(
    takeSkillReattachEntry(reopened, undefined)!.content,
    /\[Skill truncated to fit the budget after compaction; full file: \/s\/big\/SKILL\.md\]/u,
  );
});

test("an invalid kept entry restores nothing", async () => {
  const { byId, host } = fakeEntryStore();
  byId.set("session-4:loaded_skills", { id: "session-4:loaded_skills", type: "runtime/loaded_skills", data: { bogus: true } });
  const reopened = host("session-4");
  await restoreLoadedSkills(reopened);
  markSkillReattachPending(reopened);
  assert.equal(takeSkillReattachEntry(reopened, undefined), undefined);
});

test("a session compacted and closed before its next turn restores the skill after reopening", { timeout: 60_000 }, async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), "orvlet-skill-reattach-reopen-"));
  const workspace = await realpath(temporary);
  t.after(() => rm(temporary, { recursive: true, force: true }));
  await mkdir(join(workspace, ".agents", "skills", "careful"), { recursive: true });
  await writeFile(
    join(workspace, ".agents", "skills", "careful", "SKILL.md"),
    "---\nname: careful\ndescription: Work careful.\n---\n\nRULE-CAREFUL: check twice.\n",
  );
  const dbPath = join(workspace, "session.sqlite");
  const sessionId = "skill-reattach-reopen" as SessionId;
  let store = await SqliteSessionStore.openStartup({ dbPath });
  t.after(() => store.close());
  await store.createSession({ id: sessionId, projectID: "fixture" as never, directory: workspace, slug: sessionId, title: "Skill reattach reopen", version: "test" });
  const requests: string[] = [];
  let skillSent = false;
  const respond = (request: ModelRequest): ModelTextResult => {
    const text = JSON.stringify(request.messages);
    if (getCurrentModelInvocationContext()?.modelCall?.operation === "context_compaction" || text.includes("CRITICAL: Respond with TEXT ONLY")) {
      return { text: "The user asked to work carefully.", finishReason: "stop", usage: { inputTokens: 5, outputTokens: 5 } };
    }
    requests.push(text);
    if (!skillSent) {
      skillSent = true;
      return { text: "", finishReason: "tool_calls", usage: { inputTokens: 5, outputTokens: 1 }, toolCalls: [{ id: "skill-careful", name: "Skill", input: { skill: "careful" } }] };
    }
    return { text: "Done.", finishReason: "stop", usage: { inputTokens: 5, outputTokens: 1 } };
  };
  const model = {
    providerId: "fixture",
    modelId: "reattach",
    options: {},
    promptProfile: "full",
    properties: { contextWindow: 131072, supportsToolCall: true, supportsMidConversationSystem: true, inputFormat: { supportsImage: false }, outputFormat: {} },
    optionSpecs: { maxOutputTokens: { max: 2048 } },
    bind: () => model,
    async generateText(request: ModelRequest) {
      return respond(request);
    },
    async *streamText(request: ModelRequest) {
      const result = respond(request);
      for (const toolCall of result.toolCalls ?? []) yield { type: "tool_call", toolCall };
      if (result.text) {
        yield { type: "text_start", id: "t" };
        yield { type: "text_delta", id: "t", text: result.text };
        yield { type: "text_end", id: "t" };
      }
      yield { type: "finish", finishReason: result.finishReason, usage: result.usage };
    },
  } as unknown as Model;
  const createRuntime = () =>
    new AgentRuntime(
      sessionId,
      { mcp: { enabled: false }, workingDirectory: workspace, promptProfile: "full", modelSelection: { providerId: "fixture", modelId: "reattach" }, modelStreaming: "off", streamingToolExecution: "off", mode: "full" } as never,
      {
        eventStore: new InMemorySessionEventStore(),
        sessionStore: store,
        modelFactory: () => model,
        fileSystemPort: new NodeFileSystemAdapter(),
        skillPort: new NodeSkillAdapter({ homeDirectory: join(workspace, "home") }),
        permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "fixture" }) },
      },
    );

  let runtime = createRuntime();
  await runtime.executeTurn("Please use the careful skill.");
  await runtime.executeTurn("One more thing.");
  await runtime.executeTurn("And another.");
  const internal = runtime as unknown as AgentRuntimeInternal;
  const compacted = await internal.compactActiveConversation(undefined, internal.rootTraceContext, [], { model });
  assert.equal(compacted.outcome, "compacted");
  await flushLoadedSkillWrites(runtime);
  runtime.beginShutdown();
  store.close();

  store = await SqliteSessionStore.openStartup({ dbPath });
  runtime = createRuntime();
  t.after(() => runtime.beginShutdown());
  await runtime.resumeFromStore();
  requests.length = 0;
  await runtime.executeTurn("Continue.");
  assert.match(requests[0]!, /RULE-CAREFUL/u, "the reopened session restores the loaded skill");
  assert.equal(requests[0]!.match(/restored after the conversation was summarized/gu)?.length, 1, "restored once");
});
