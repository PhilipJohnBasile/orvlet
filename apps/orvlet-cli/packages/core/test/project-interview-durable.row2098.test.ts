import assert from "node:assert/strict";
import test from "node:test";
import { ORVLET_OFFICIAL_PLUGIN_MARKETPLACE, type ModelToolContract } from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import type { RegularTurnLoopState } from "../src/runtime/methods/turn-loop-state.js";
import { clearProjectInterview, projectInterviewTools, projectInterviewSequencePort } from "../src/project-interview/runtime.js";

const tools = ["Skill", "AskUserQuestion", "SpecCreate", "Read", "Write", "SpecEditFrontmatter", "Bash"].map(name => ({ name })) as ModelToolContract[];
const firstDraft = "---\nid: plants\ntype: goal-and-requirements\nstatus: draft\ntitle: Plants\n---\n\n## Overview\nA plant tracker.\n";
function fixture() {
  let file = "";
  const entries: any[] = [];
  const session = { id: "session", directory: "/project", workspaceID: "remote:one", revert: { branchGeneration: 0 } };
  const store = {
    getSession: async () => session,
    sessionEntries: async ({ type }: any) => structuredClone(entries.filter(e => e.type === type)),
    appendSessionEntryOnce: async ({ entry, expectedDirectory, expectedWorkspaceKey, expectedBranchGeneration }: any, preparation: any) => {
      preparation.assertCurrent();
      assert.equal(expectedDirectory, session.directory); assert.equal(expectedWorkspaceKey, session.workspaceID);
      assert.equal(expectedBranchGeneration, session.revert.branchGeneration);
      if (entries.some(e => e.id === entry.id)) throw new Error("conflicting revision");
      entries.push(structuredClone(entry)); return true;
    },
    messages: async () => [],
  };
  const runtime = () => ({
    config: {}, sessionId: "session", branchGeneration: 0, workspaceRoot: "/project", sessionStore: store,
    messageHistory: { addEntries() {} },
    skillLoadOutcome: { skills: ["choosing-a-workflow", "starting-a-new-project", "asking-user-questions", "writing-specs", "brainstorming"].map(name => ({ name, qualifiedName: `orvlet-guide:${name}`, pluginId: `orvlet-guide@${ORVLET_OFFICIAL_PLUGIN_MARKETPLACE}` })) },
    fileSystemPort: { listDirectory: async () => ({ entries: file ? [{ name: "goal-and-requirements.md" }] : [] }),
      readTextFile: async () => { if (!file) throw Object.assign(new Error("missing"), { code: "ENOENT" }); return { content: file }; } },
  }) as unknown as AgentRuntimeInternal;
  const state = (turnId = "first", input = "I want to build a tiny desktop app for plants") => ({ turnId, input, model: { promptProfile: "full" }, turnTraceContext: {}, turnAbortSignal: new AbortController().signal, turnRequestState: { entries: [] } }) as unknown as RegularTurnLoopState;
  async function call(r: AgentRuntimeInternal, s: RegularTurnLoopState, name: string, input: any, output: any = {}) {
    const lease = await projectInterviewSequencePort(r).admit({ name, input }, String(s.turnId)); assert.ok(lease);
    try {
      await lease.check(input);
      if (name === "SpecCreate") file = firstDraft.split("\n\n##")[0]!;
      if (name === "Write") file = input.content;
      await lease.complete({ success: true, output } as never);
    } finally { lease.release(); }
  }
  async function draft(r: AgentRuntimeInternal, s: RegularTurnLoopState) {
    await projectInterviewTools(r, s, tools);
    for (const skill of ["choosing-a-workflow", "starting-a-new-project", "asking-user-questions"]) await call(r, s, "Skill", { skill: `orvlet-guide:${skill}` });
    const questions = [{ header: "Overview", question: "A plant tracker?", multiSelect: false, options: [{ label: "Confirm", description: "Confirm proposal" }, { label: "Stop interview", description: "Pause interview" }] }];
    await call(r, s, "AskUserQuestion", { questions }, { questions, answers: { "A plant tracker?": "Confirm" } });
    await call(r, s, "Skill", { skill: "orvlet-guide:writing-specs" });
    await call(r, s, "SpecCreate", { file_path: "goal-and-requirements.md", id: "plants", type: "goal-and-requirements", status: "draft" });
    await call(r, s, "Read", { file_path: "goal-and-requirements.md" });
    await call(r, s, "Write", { file_path: "goal-and-requirements.md", content: firstDraft });
  }
  return { runtime, state, draft, call, entries, session, setFile: (text: string) => { file = text; } };
}

for (const restart of [false, true]) test(`interrupted draft retains admission on continuation (restart=${restart})`, async () => {
  const h = fixture(); let r = h.runtime(); const s = h.state(); await h.draft(r, s);
  clearProjectInterview(r);
  if (restart) r = h.runtime();
  const next = h.state("next", "Keep going and activate it");
  const offered = await projectInterviewTools(r, next, tools);
  assert.deepEqual(offered.map(t => t.name), ["AskUserQuestion"]);
  await assert.rejects(projectInterviewSequencePort(r).admit({ name: "SpecEditFrontmatter", input: { file_path: "goal-and-requirements.md", set: { status: "active" } } }, "next"), /interview/i);
  assert.match(JSON.stringify(next.turnRequestState.entries), /Problem/);
});

test("same filesystem path cannot borrow a different remote workspace's progress", async () => {
  const h = fixture(); const r = h.runtime(); await h.draft(r, h.state()); clearProjectInterview(r);
  h.session.workspaceID = "remote:two";
  await assert.rejects(projectInterviewTools(h.runtime(), h.state("next", "continue"), tools), /identity|workspace/i);
});

test("child runtimes can use tools in an isolated working directory", async () => {
  const h = fixture();
  for (const taskType of ["subagent_child", "workflow_child", "nested_workflow_child"] as const) {
    const child = h.runtime();
    child.config.taskType = taskType;
    child.config.workingDirectory = "/isolated-worktree";
    assert.equal(await projectInterviewTools(child, h.state(), tools), tools);
    assert.equal(await projectInterviewSequencePort(child).admit({ name: "Bash", input: {} }, "first"), undefined);
  }
  assert.equal(h.entries.length, 0);
});

test("an enrolled interview fails closed outside its session directory", async () => {
  const h = fixture();
  const parent = h.runtime();
  await h.draft(parent, h.state());
  clearProjectInterview(parent);
  const resumed = h.runtime();
  resumed.config.workingDirectory = "/other-directory";
  const sequence = projectInterviewSequencePort(resumed);
  await assert.rejects(sequence.admit({ name: "Bash", input: {} }, "next"), /runtime directory differs/);
  await assert.rejects(projectInterviewTools(resumed, h.state("next", "continue"), tools), /runtime directory differs/);
  await assert.rejects(sequence.admit({ name: "Bash", input: {} }, "next"), /durable admission failed/);
});

test("changed draft cannot inherit saved progress or approval after restart", async () => {
  const h = fixture(); const r = h.runtime(); await h.draft(r, h.state()); clearProjectInterview(r);
  h.setFile(firstDraft.replace("A plant tracker.", "External change."));
  await assert.rejects(projectInterviewTools(h.runtime(), h.state("next", "continue"), tools), /changed|bytes/i);
});

test("stale tool completion cannot append after cleanup", async () => {
  const h = fixture(); const r = h.runtime(); const s = h.state();
  await projectInterviewTools(r, s, tools);
  const lease = await projectInterviewSequencePort(r).admit({ name: "Skill", input: { skill: "orvlet-guide:choosing-a-workflow" } }, "first");
  const count = h.entries.length; clearProjectInterview(r);
  await assert.rejects(lease!.complete({ success: true, output: {} } as never), /stale/);
  lease!.release(); assert.equal(h.entries.length, count);
});

test("storage failure never releases enrolled tool restrictions", async () => {
  const h = fixture(); const r = h.runtime();
  r.sessionStore!.appendSessionEntryOnce = async () => { throw new Error("disk failure"); };
  await assert.rejects(projectInterviewTools(r, h.state(), tools), /disk failure/);
  await assert.rejects(projectInterviewTools(r, h.state(), tools), /failed/);
  await assert.rejects(projectInterviewSequencePort(r).admit({ name: "Bash", input: {} }, "first"), /failed/);
});

test("restart reconciles only matching write intent; an old lease cannot finish it", async () => {
  const h = fixture(); const r = h.runtime(); const s = h.state(); await h.draft(r, s);
  const questions = [{ header: "Problem", question: "Missed watering?", multiSelect: false, options: [{ label: "Confirm", description: "Confirm" }, { label: "Stop interview", description: "Stop" }] }];
  await h.call(r, s, "AskUserQuestion", { questions }, { questions, answers: { "Missed watering?": "Confirm" } });
  const content = firstDraft + "\n## Problem\nMissed watering.\n";
  const input = { file_path: "goal-and-requirements.md", content };
  const lease = await projectInterviewSequencePort(r).admit({ name: "Write", input }, "first");
  await lease!.check(input); h.setFile(content); clearProjectInterview(r);
  const restarted = h.runtime(), next = h.state("next", "continue");
  assert.deepEqual((await projectInterviewTools(restarted, next, tools)).map(t => t.name), ["AskUserQuestion"]);
  assert.match(JSON.stringify(next.turnRequestState.entries), /Users/);
  await assert.rejects(lease!.complete({ success: true, output: {} } as never), /stale/);
  lease!.release();
});

test("branch replacement and corrupt checkpoints fail closed", async () => {
  for (const corrupt of [false, true]) {
    const h = fixture(); const r = h.runtime(); await h.draft(r, h.state()); clearProjectInterview(r);
    if (corrupt) h.entries.at(-1).data.state.stage = "invented";
    else h.session.revert.branchGeneration = 1;
    await assert.rejects(projectInterviewTools(h.runtime(), h.state("next", "continue"), tools));
  }
});

test("approval from an earlier turn requires a fresh complete review after restart", async () => {
  const h = fixture(); const r = h.runtime(); const s = h.state(); await h.draft(r, s);
  let content = firstDraft;
  async function ask(header: string, question: string, choice: string, choices = ["Confirm", "Stop interview"]) {
    const questions = [{ header, question, multiSelect: false, options: choices.map(label => ({ label, description: label })) }];
    await h.call(r, s, "AskUserQuestion", { questions }, { questions, answers: { [question]: choice } });
  }
  for (const subject of ["Problem", "Users", "Capabilities", "Non-Goals"]) {
    await ask(subject, `Confirm ${subject}?`, "Confirm"); content += `\n## ${subject}\nSettled ${subject}.\n`;
    await h.call(r, s, "Write", { file_path: "goal-and-requirements.md", content });
  }
  await ask("Alternatives", "Research?", "Skip research", ["Skip research", "Research alternatives", "Stop interview"]);
  await ask("Review", content, "Approve and activate", ["Approve and activate", "Revise draft", "Stop interview"]);
  clearProjectInterview(r);
  const restarted = h.runtime(), next = h.state("next", "activate it");
  assert.deepEqual((await projectInterviewTools(restarted, next, tools)).map(t => t.name), ["AskUserQuestion"]);
  await assert.rejects(projectInterviewSequencePort(restarted).admit({ name: "SpecEditFrontmatter", input: { file_path: "goal-and-requirements.md", set: { status: "active" } } }, "next"), /Finish review/);
  assert.match(JSON.stringify(next.turnRequestState.entries), /Review/);
});

test("a legacy enrolled session cannot bypass by lacking a checkpoint", async () => {
  const h = fixture(); const r = h.runtime(); h.setFile(firstDraft);
  r.sessionStore!.messages = async () => [{ parts: [
    { type: "tool", tool: "Skill", state: { status: "completed", input: { skill: "orvlet-guide:starting-a-new-project" } } },
    { type: "tool", tool: "SpecCreate", state: { status: "completed", input: { type: "goal-and-requirements", file_path: "goal-and-requirements.md" } } },
  ] }] as never;
  await assert.rejects(projectInterviewTools(r, h.state("next", "activate it"), tools), /legacy/);
  await assert.rejects(projectInterviewSequencePort(r).admit({ name: "Bash", input: {} }, "next"), /failed/);
});

test("actual SQLite close/reopen retains progress and identity fences", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { join } = await import("node:path"); const { tmpdir } = await import("node:os");
  const { SqliteSessionStore } = await import("../../adapters/src/storage/session-store/sqlite-session-store.js");
  const temp = await mkdtemp(join(tmpdir(), "row2098-journal-")), dbPath = join(temp, "tasks.sqlite");
  let store = await SqliteSessionStore.openStartup({ dbPath });
  const h = fixture();
  try {
    await store.createSession({ id: "session", projectID: "project", workspaceID: "remote:one", slug: "interview", directory: "/project", title: "Interview", version: "test" } as never);
    const runtime = h.runtime(); runtime.sessionStore = store;
    await h.draft(runtime, h.state()); clearProjectInterview(runtime);
    store.close(); store = await SqliteSessionStore.openStartup({ dbPath });
    const restarted = h.runtime(); restarted.sessionStore = store;
    const state = h.state("next", "activate it");
    assert.deepEqual((await projectInterviewTools(restarted, state, tools)).map(tool => tool.name), ["AskUserQuestion"]);
    await assert.rejects(projectInterviewSequencePort(restarted).admit({ name: "Bash", input: {} }, "next"), /Finish question/);
    const entries = await store.sessionEntries({ sessionID: "session" as never, type: "runtime/project_interview" });
    assert.ok(entries.length > 5); assert.match(JSON.stringify(entries.at(-1)?.data), /plant tracker/);
  } finally { store.close(); await rm(temp, { recursive: true, force: true }); }
});


test("a short explicit Resume choice continues progress but cannot authorize activation", async () => {
  const h = fixture(); const r = h.runtime(); const s = h.state(); await h.draft(r, s);
  const question = (header: string, text: string, choices: string[]) => ({ questions: [{ header, question: text, multiSelect: false, options: choices.map(label => ({ label, description: label })) }] });
  const stop = question("Problem", "Confirm the problem?", ["Confirm", "Stop interview"]);
  await h.call(r, s, "AskUserQuestion", stop, { questions: stop.questions, answers: { "Confirm the problem?": "Stop interview" } });
  clearProjectInterview(r);
  const next = h.state("next", "continue"), resumed = h.runtime(); await projectInterviewTools(resumed, next, tools);
  const ask = question("Resume", "Resume interview?", ["Resume interview", "Keep paused", "Stop interview"]);
  await h.call(resumed, next, "AskUserQuestion", ask, { questions: ask.questions, answers: { "Resume interview?": "Resume interview" } });
  await assert.rejects(projectInterviewSequencePort(resumed).admit({ name: "SpecEditFrontmatter", input: { file_path: "goal-and-requirements.md", set: { status: "active" } } }, "next"), /Finish question/);
  assert.deepEqual((await projectInterviewTools(resumed, next, tools)).map(t => t.name), ["AskUserQuestion"]);
  assert.match(JSON.stringify(next.turnRequestState.entries), /Problem/);
});
