import assert from "node:assert/strict";
import test from "node:test";
import { ProjectInterviewGuard, APPROVE_REVIEW } from "../src/project-interview/guard.js";
import type { ToolExecutionResult } from "../src/tool/types.js";

const correction = "Both my roommate and I care for the plants; record who last watered each plant.";
const draft = "---\nid: plants\ntype: goal-and-requirements\nstatus: draft\ntitle: Plants\n---\n\n## Overview\nPlant care.\n\n## Problem\nMissed watering.\n\n## Users\nOne plant owner.\n\n## Capabilities\nReminders only.\n\n## Non-Goals\nNo multi-user collaboration.\n\n## User Corrections\n- " + JSON.stringify(correction) + "\n";
function question(header: string, text: string) {
  return { questions: [{ header, question: text, multiSelect: false, options: [header === "Corrections" ? "Accept correction resolution" : header === "Overview" ? "Confirm" : APPROVE_REVIEW, "Revise draft", "Stop interview"].map(label => ({ label, description: label })) }] };
}
async function fixture(stage = "review", saved = draft) {
  let file = saved, checkpoint: any;
  const guard = new ProjectInterviewGuard("turn", "/project", async () => file, "", async state => { checkpoint = structuredClone(state); });
  await guard.restore({ ...guard.snapshot(), stage: stage as never, section: saved ? 4 : 0, saved, ...(saved ? { specId: "plants", corrections: [correction] } : {}) });
  async function call(name: string, input: any, output: any = {}, success = true) {
    const lease = await guard.admit(name, input, "turn"); assert.ok(lease);
    try { await lease.check(input); if (success && name === "Write") file = input.content; await lease.complete({ success, output } as ToolExecutionResult); }
    finally { lease.release(); }
  }
  if (saved && guard.tools().includes("Skill")) await call("Skill", { skill: "orvlet-guide:writing-specs" });
  const ask = async (header: string, text: string, answer: string, notes?: string) => {
    const input = question(header, text);
    await call("AskUserQuestion", input, { questions: input.questions, answers: { [text]: answer }, ...(notes ? { annotations: { [text]: { notes } } } : {}) });
  };
  return { guard, call, ask, file: () => file, setFile: (value: string) => { file = value; }, checkpoint: () => checkpoint };
}
const resolution = (text: string) => `Proposed resolution\nShared care and last-waterer tracking replace the single-user restriction.\nAccepting confirms that the core sections incorporate your corrections, or that the stated conflict resolution is what you want.\n${text}`;

test("appendix-only correction cannot proceed directly to ordinary Review or activation", async () => {
  const h = await fixture();
  await assert.rejects(h.ask("Review", draft, APPROVE_REVIEW), /Corrections|correction/);
  await assert.rejects(h.call("SpecEditFrontmatter", { file_path: "goal-and-requirements.md", set: { status: "active" } }), /interview/);
});

test("resolution requires exact saved bytes, a proposal and plain explicit acceptance, then separate final approval", async () => {
  const h = await fixture();
  assert.equal(h.guard.stage, "corrections");
  await assert.rejects(h.ask("Corrections", "Everything is fixed", "Accept correction resolution"), /complete|resolution|draft/i);
  await assert.rejects(h.ask("Corrections", draft, "Accept correction resolution"), /No question was shown.*proposed reconciliation/);
  await h.ask("Corrections", `I propose the changes shown below for your correction; resolve any remaining conflict explicitly.\n${draft}`, "Accept correction resolution");
  assert.equal(h.guard.stage, "review");
  await assert.rejects(h.call("SpecEditFrontmatter", { file_path: "goal-and-requirements.md", set: { status: "active" } }), /Finish review/);
  await h.ask("Review", draft, APPROVE_REVIEW);
  h.setFile(draft.replace("Reminders only.", "External change."));
  await assert.rejects(h.call("SpecEditFrontmatter", { file_path: "goal-and-requirements.md", set: { status: "active" } }), /changed|reviewed/);
});

test("annotation never accepts resolution and subsequent revised bytes require resolution again", async () => {
  const h = await fixture();
  await h.ask("Corrections", resolution(draft), "Accept correction resolution", "No, include shared care.");
  assert.equal(h.guard.stage, "write");
  const revised = draft.replace("One plant owner.", "Both roommates share plant care.").replace("Reminders only.", "Record who last watered each plant.").replace("No multi-user collaboration.", "No weather service integration.") + '- "No, include shared care."\n';
  await h.call("Write", { file_path: "goal-and-requirements.md", content: revised });
  assert.equal(h.guard.stage, "corrections");
  await h.ask("Corrections", resolution(revised), "Accept correction resolution");
  const restored = new ProjectInterviewGuard("restart", "/project", async () => revised);
  await restored.restore(h.checkpoint()); assert.equal(restored.stage, "review");
  await h.ask("Review", revised, "Revise draft");
  await h.call("Write", { file_path: "goal-and-requirements.md", content: revised + "\nFurther change.\n" });
  assert.equal(h.guard.stage, "corrections");
});

test("Overview requires actual successful writing-specs invocation before the first save", async () => {
  const h = await fixture("question", "");
  await h.ask("Overview", "Plant tracker?", "Confirm");
  await assert.rejects(h.call("SpecCreate", { file_path: "goal-and-requirements.md", id: "plants", type: "goal-and-requirements", status: "draft" }), /writing|Skill|interview/);
  await assert.rejects(h.call("Skill", { skill: "orvlet-guide:brainstorming" }), /required|writing/);
  await h.call("Skill", { skill: "orvlet-guide:writing-specs" }, {}, false);
  assert.deepEqual(h.guard.tools(), ["Skill"]);
  await h.call("Skill", { skill: "orvlet-guide:writing-specs" });
  assert.deepEqual(h.guard.tools(), ["SpecCreate"]);
  const restored = new ProjectInterviewGuard("restart", "/project", async () => "");
  await restored.restore(h.checkpoint()); assert.deepEqual(restored.tools(), ["SpecCreate"]);
});


test("old matching pending Write is recovered without fabricating a writing-specs invocation", async () => {
  const { createHash } = await import("node:crypto");
  const next = draft + "\nChanged bytes.\n";
  const old: any = { ...new ProjectInterviewGuard("old", "/project", async () => draft).snapshot(), stage: "write", revising: true, section: 4, specId: "plants", saved: draft, pending: { tool: "Write", contentHash: createHash("sha256").update(next).digest("hex") } };
  delete old.writingSkillLoaded; delete old.correctionResolutionHash;
  const restored = new ProjectInterviewGuard("restart", "/project", async () => next);
  await restored.restore(old);
  assert.equal(restored.snapshot().saved, next);
  assert.equal(restored.snapshot().writingSkillLoaded, false);
  assert.deepEqual(restored.tools(), ["Skill"]);
  const paused = new ProjectInterviewGuard("paused-restart", "/project", async () => next);
  await assert.rejects(paused.restore({ ...old, stage: "paused", resumeStage: "write" }), /interview/);
});
