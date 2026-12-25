import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelToolContract } from "@orvlet/contracts";
import { SqliteSessionStore } from "../../adapters/src/storage/session-store/sqlite-session-store.js";
import { ProjectInterviewGuard, RESOLUTION_NOTICE } from "../src/project-interview/guard.js";
import { interviewJournal } from "../src/project-interview/journal.js";
import { clearProjectInterview, projectInterviewTools, projectInterviewSequencePort } from "../src/project-interview/runtime.js";
import type { GuardState } from "../src/project-interview/state.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import type { RegularTurnLoopState } from "../src/runtime/methods/turn-loop-state.js";

const draft = "---\nid: plants\ntype: goal-and-requirements\nstatus: draft\ntitle: Plants\n---\n" +
  ["Overview", "Problem", "Users", "Capabilities", "Non-Goals"].map(s => `\n## ${s}\nConfirmed ${s}.\n`).join("");
const tools = ["Skill", "AskUserQuestion", "Write", "Read", "SpecEditFrontmatter", "WebFetch"].map(name => ({ name })) as ModelToolContract[];
const choices = { Corrections: ["Accept correction resolution", "Revise draft", "Stop interview"], "Non-Goals": ["Confirm", "Stop interview"], Alternatives: ["Research alternatives", "Skip research", "Stop interview"], Research: ["Continue without research", "Keep researching", "Stop interview"], Resume: ["Resume interview", "Keep paused", "Stop interview"], Review: ["Approve and activate", "Revise draft", "Stop interview"] };

async function fixture(stage: GuardState["stage"], resumeStage?: GuardState["stage"]) {
  const directory = await mkdtemp(join(tmpdir(), "row2098-final-review-")), dbPath = join(directory, "sessions.sqlite");
  let store = await SqliteSessionStore.openStartup({ dbPath }), file = draft, turn = 0;
  await store.createSession({ id: "session", projectID: "project", workspaceID: "remote:one", slug: "interview", directory: "/project", title: "Interview", version: "test" } as never);
  const runtime = () => ({ config: {}, sessionId: "session", branchGeneration: 0, workspaceRoot: "/project", sessionStore: store,
    messageHistory: { addEntries() {} }, fileSystemPort: { readTextFile: async () => ({ content: file }) },
  }) as unknown as AgentRuntimeInternal;
  let r = runtime(), s: RegularTurnLoopState;
  const seed = { ...new ProjectInterviewGuard("seed", "/project", async () => file).snapshot(), writingSkillLoaded: true };
  await (await interviewJournal(r))!.save({ ...seed, stage, resumeStage, section: 4, specId: "plants", saved: file }, () => {});
  async function restart() {
    clearProjectInterview(r); store.close(); store = await SqliteSessionStore.openStartup({ dbPath }); r = runtime();
    s = { turnId: `turn-${++turn}`, input: "continue", model: { promptProfile: "full" }, turnTraceContext: {}, turnRequestState: { entries: [] } } as unknown as RegularTurnLoopState;
    await projectInterviewTools(r, s, tools);
  }
  const state = async () => (await interviewJournal(r))!.state!;
  async function call(name: string, input: any, output: any = {}) {
    const lease = await projectInterviewSequencePort(r).admit({ name, input }, String(s.turnId)); assert.ok(lease);
    try { await lease.check(input); if (name === "Write") file = input.content; await lease.complete({ success: true, output } as never); }
    finally { lease.release(); }
  }
  async function ask(header: keyof typeof choices, answer: string, notes?: string) {
    const question = header === "Corrections" ? `Proposed resolution\nResolve the changes in this draft.\n${RESOLUTION_NOTICE}\n${file}` : header === "Review" ? `Review complete draft:\n${file}` : `${header}?`;
    const questions = [{ header, question, multiSelect: false, options: choices[header].map(label => ({ label, description: label })) }];
    await call("AskUserQuestion", { questions }, { questions, answers: { [question]: answer }, ...(notes === undefined ? {} : { annotations: { [question]: { notes } } }) });
  }
  async function saveCorrections(research = false) {
    const current = await state();
    const content = draft + "\n## User Corrections\n" + current.corrections.map(c => `- ${JSON.stringify(c)}\n`).join("") +
      (research ? "\n## Alternatives Considered\nResearch status: Skipped by user.\nNo verified shortlist was produced.\n" : "");
    await call("Write", { file_path: "goal-and-requirements.md", content });
    return content;
  }
  await restart();
  return { restart, state, ask, call, saveCorrections, file: () => file, cleanup: async () => { clearProjectInterview(r); store.close(); await rm(directory, { recursive: true, force: true }); } };
}

test("Stop -> restored Resume -> Stop -> restored Resume preserves destination in SQLite", async () => {
  const h = await fixture("alternatives");
  try {
    await h.ask("Alternatives", "Stop interview");
    for (let cycle = 0; cycle < 2; cycle++) {
      await h.restart(); assert.equal((await h.state()).stage, "resume");
      await h.ask("Resume", "Stop interview");
      assert.equal((await h.state()).resumeStage, "alternatives");
    }
    await h.restart(); await h.ask("Resume", "Resume interview");
    assert.equal((await h.state()).stage, "alternatives");
    await assert.rejects(h.call("SpecEditFrontmatter", { file_path: "goal-and-requirements.md", set: { status: "active" } }), /interview/);
    await h.ask("Alternatives", "Skip research"); await h.ask("Review", "Approve and activate");
    assert.equal((await h.state()).stage, "activate");
  } finally { await h.cleanup(); }
});

for (const header of ["Non-Goals", "Alternatives", "Research", "Resume", "Review"] as const) {
  for (const kind of ["free text", "annotation", "Stop annotation"] as const) test(`${header}: ${kind} survives restart and cannot disappear at the next save`, async () => {
    const stage = header === "Non-Goals" ? "question" : header === "Alternatives" ? "alternatives" : header === "Research" ? "research" : header === "Resume" ? "paused" : "review";
    const h = await fixture(stage, header === "Resume" ? "review" : undefined);
    const correction = `  Retain ${header} ${kind}: two households, no lost notes.\n`;
    try {
      const action = header === "Non-Goals" ? "Confirm" : header === "Alternatives" ? "Research alternatives" : header === "Research" ? "Continue without research" : header === "Resume" ? "Resume interview" : "Approve and activate";
      await h.ask(header, kind === "free text" ? correction : kind === "Stop annotation" ? "Stop interview" : action, kind === "free text" ? undefined : correction);
      const after = await h.state(); assert.deepEqual(after.corrections, [correction]);
      assert.notEqual(after.stage, "activate");
      if (header === "Alternatives") assert.notEqual(after.stage, "research", "annotated consent does not authorize network research");
      if (header === "Research") assert.equal(after.researchSkipped, false, "annotation does not authorize skipping");
      if (header === "Resume" || kind === "Stop annotation") assert.equal(after.stage, "paused");
      await h.restart(); assert.deepEqual((await h.state()).corrections, [correction]);
      if ((await h.state()).stage === "resume") await h.ask("Resume", "Resume interview");
      if (header === "Non-Goals" && (await h.state()).stage === "question") await h.ask("Non-Goals", "Confirm");
      if (header === "Alternatives") await h.ask("Alternatives", "Skip research");
      if (header === "Research") await h.ask("Research", "Continue without research");
      assert.equal((await h.state()).stage, header === "Research" ? "research-save" : "write");
      await assert.rejects(h.call("Write", { file_path: "goal-and-requirements.md", content: draft }), /correction/i);
      const saved = await h.saveCorrections(header === "Research");
      await h.restart(); assert.equal(h.file(), saved); assert.deepEqual((await h.state()).corrections, [correction]);
      if (header === "Non-Goals") await h.ask("Alternatives", "Skip research");
      assert.equal((await h.state()).stage, "corrections");
      await h.ask("Corrections", "Accept correction resolution"); await h.restart();
      assert.equal((await h.state()).stage, "review"); await h.ask("Review", "Approve and activate");
      assert.equal((await h.state()).stage, "activate");
    } finally { await h.cleanup(); }
  });
}


test("annotated Alternatives skip is retained without authorizing skipping", async () => {
  const h = await fixture("alternatives");
  try {
    await h.ask("Alternatives", "Skip research", "Also include both households.");
    assert.equal((await h.state()).stage, "alternatives");
    await h.restart(); await h.ask("Alternatives", "Skip research");
    assert.equal((await h.state()).stage, "write");
    await assert.rejects(h.ask("Review", "Approve and activate"), /Finish write/);
    await h.saveCorrections(); assert.equal((await h.state()).stage, "corrections");
  } finally { await h.cleanup(); }
});

test("already-paused close preserves destination; old corrupt destinations fail closed", async () => {
  const guard = new ProjectInterviewGuard("turn", "/project", async () => "");
  guard.stage = "alternatives"; guard.close(); guard.close();
  assert.equal(guard.snapshot().resumeStage, "alternatives");
  for (const resumeStage of ["resume", "paused"] as const) {
    const restored = new ProjectInterviewGuard("next", "/project", async () => "");
    await assert.rejects(restored.restore({ ...guard.snapshot(), resumeStage }), /invalid saved resume destination/);
  }
});
