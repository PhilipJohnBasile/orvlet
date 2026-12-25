import assert from "node:assert/strict";
import test from "node:test";
import { ProjectInterviewGuard, interviewDepth, SUBJECTS, STOP_INTERVIEW, APPROVE_REVIEW, RESOLUTION_NOTICE } from "../src/project-interview/guard.ts";
import { isNewProjectIdea } from "../src/project-interview/runtime.ts";
import type { ToolExecutionResult } from "../src/tool/types.ts";

const fm = '---\nid: plants\ntype: goal-and-requirements\ntitle: Plants\nstatus: draft\n---\n';
const corrections = (text: string) => `\n## User Corrections\n- ${JSON.stringify(text)}\n`;
const body = (count: number) => fm + SUBJECTS.slice(0, count).map(s => `\n## ${s}\nSettled ${s} for the shared apartment.\n`).join('');
function harness(idea = "") {
  let file = "";
  const guard = new ProjectInterviewGuard("turn", "/project", async () => file, idea, async () => {}, (_input, output) => (output as { result?: string })?.result);
  async function call(name: string, input: unknown, output: unknown = {}, success = true) {
    if (name === "SpecCreate" && guard.stage === "create" && guard.tools().includes("Skill")) await call("Skill", { skill: "orvlet-guide:writing-specs" });
    const lease = await guard.admit(name, input, "turn");
    assert.ok(lease);
    try {
      await lease.check(input);
      if (success && name === "Write") file = (input as { content: string }).content;
      await lease.complete({ success, output } as ToolExecutionResult);
    } finally { lease.release(); }
  }
  const question = (header: string, text = `I infer ${header} for this plant app. Is that correct?`) => ({ questions: [{ header, question: text, multiSelect: false,
    options: header === "Alternatives" ? ["Skip research", "Research alternatives", STOP_INTERVIEW].map(label => ({ label, description: label })) : [{ label: header === "Review" ? APPROVE_REVIEW : "Confirm", description: "Accept the proposed content" }, { label: STOP_INTERVIEW, description: "Keep the draft and stop" }] }] });
  async function ask(header: string, answer = "Confirm", text?: string) {
    const input = question(header, text);
    await call("AskUserQuestion", input, { questions: input.questions, answers: answer ? { [input.questions[0]!.question]: answer } : {} });
  }
  async function start() {
    for (const skill of ["choosing-a-workflow", "starting-a-new-project", "asking-user-questions"])
      await call("Skill", { skill: `orvlet-guide:${skill}` });
  }
  async function draft(research = false) {
    await start();
    for (const [index, section] of SUBJECTS.entries()) {
      await ask(section);
      if (index === 0) {
        await call("SpecCreate", { file_path: "goal-and-requirements.md", id: "plants", type: "goal-and-requirements", status: "draft" });
        await call("Read", { file_path: "goal-and-requirements.md" });
      }
      await call("Write", { file_path: "goal-and-requirements.md", content: body(index + 1) });
    }
    await ask("Alternatives", research ? "Research alternatives" : "Skip research");
  }
  async function resolveCorrections() {
    const text = `Proposed resolution\nAccept the changes or stated conflict resolution.\n${RESOLUTION_NOTICE}\n${file}`;
    const questions = [{ header: "Corrections", question: text, multiSelect: false, options: ["Accept correction resolution", "Revise draft", STOP_INTERVIEW].map(label => ({ label, description: label })) }];
    await call("AskUserQuestion", { questions }, { questions, answers: { [text]: "Accept correction resolution" } });
  }
  return { guard, call, ask, start, draft, question, resolveCorrections, setFile: (text: string) => { file = text; } };
}

test("explicit project intent does not capture ordinary checks, fixes, or opting out", () => {
  assert.equal(isNewProjectIdea("I want to build a tiny desktop app for plants"), true);
  for (const text of ["Review my app", "I want to fix my app", "How do I build an app?", "I want to build an app without the interview"])
    assert.equal(isNewProjectIdea(text), false, text);
});
test("router cannot be skipped, failures do not advance, concurrent calls cannot race", async () => {
  const h = harness();
  await assert.rejects(h.call("Skill", { skill: "orvlet-guide:starting-a-new-project" }), /required official/);
  await h.call("Skill", { skill: "orvlet-guide:choosing-a-workflow" }, {}, false);
  assert.equal(h.guard.stage, "router");
  const lease = await h.guard.admit("Skill", { skill: "orvlet-guide:choosing-a-workflow" }, "turn");
  await assert.rejects(h.guard.admit("Skill", {}, "turn"), /wait for/);
  lease!.release();
  await assert.rejects(h.guard.admit("Write", {}, "stale-turn"), /stale turn/);
});
test("answers precede valid draft saves and saves precede the next question", async () => {
  const h = harness(); await h.start();
  await assert.rejects(h.call("Write", {}), /Finish question/);
  await h.ask("Overview", "Actually my roommate and I share care.");
  await h.call("SpecCreate", { file_path: "goal-and-requirements.md", id: "plants", type: "goal-and-requirements", status: "draft" });
  await h.call("Read", { file_path: "goal-and-requirements.md" });
  await assert.rejects(h.ask("Problem"), /Finish write/);
  await assert.rejects(h.call("Write", { file_path: "goal-and-requirements.md", content: body(1).split("\n").map((line, i) => `${i + 1}\t${line}`).join("\n") }), /Remove every line-number/);
  for (const content of ["## Overview\nNo frontmatter", body(1).replace("draft", "active"), body(5), body(1).replace("Settled Overview for the shared apartment.", "")])
    await assert.rejects(h.call("Write", { file_path: "goal-and-requirements.md", content }));
  await assert.rejects(h.call("Write", { file_path: "../goal-and-requirements.md", content: body(1) }), /Only the workspace/);
  await h.call("Write", { file_path: "goal-and-requirements.md", content: body(1) + corrections("Actually my roommate and I share care.") });
  assert.equal(h.guard.stage, "question"); assert.equal(h.guard.section, 1);
});
test("full saved draft requires explicit review; mutation invalidates activation", async () => {
  const h = harness(); await h.draft();
  await assert.rejects(h.call("SpecEditFrontmatter", { file_path: "goal-and-requirements.md", set: { status: "active" } }), /Finish review/);
  await assert.rejects(h.ask("Review", APPROVE_REVIEW, "Approve it?"), /complete current saved/);
  await h.ask("Review", APPROVE_REVIEW, `Review this:\n${body(5)}`);
  h.setFile(body(5) + "changed");
  await assert.rejects(h.call("SpecEditFrontmatter", { file_path: "goal-and-requirements.md", set: { status: "active" } }), /changed after review/);
});
test("review correction requires a new save and review; blank review never activates", async () => {
  const h = harness(); await h.draft();
  await h.ask("Review", "Change the reminders", body(5));
  assert.equal(h.guard.stage, "write");
  const corrected = body(5) + corrections("Change the reminders");
  await h.call("Write", { file_path: "goal-and-requirements.md", content: corrected });
  assert.equal(h.guard.stage, "corrections");
  await h.resolveCorrections();
  await h.ask("Review", "", corrected);
  assert.equal(h.guard.stage, "paused");
});
test("stop and stale completion never advance; early model completion is bounded", async () => {
  const h = harness(); await h.start(); await h.ask("Overview", STOP_INTERVIEW);
  assert.equal(h.guard.active, false);
  const j = harness();
  const lease = await j.guard.admit("Skill", { skill: "orvlet-guide:choosing-a-workflow" }, "turn");
  j.guard.close(); await assert.rejects(lease!.check({}), /stopped/); await lease!.complete({ success: true, output: {} } as ToolExecutionResult); lease!.release();
  assert.equal(j.guard.stage, "paused");
  const k = harness(); assert.equal(k.guard.continueAfterEarlyStop(), true);
  assert.throws(() => k.guard.continueAfterEarlyStop(), /incomplete/);
});

test("approved activation is bound again to the bytes read by the actual mutation handler", async () => {
  const h = harness(); await h.draft();
  await h.ask("Review", APPROVE_REVIEW, body(5));
  const lease = await h.guard.admit("SpecEditFrontmatter", { file_path: "goal-and-requirements.md", set: { status: "active" }, remove: [], addList: {}, removeList: {} }, "turn");
  lease!.verifyReadContent("/project/goal-and-requirements.md", body(5));
  assert.throws(() => lease!.verifyReadContent("/project/goal-and-requirements.md", body(5) + "changed"), /bytes read/);
  await lease!.complete({ success: true, output: { status: "success" } } as ToolExecutionResult);
  lease!.release(); assert.equal(h.guard.stage, "done");
});

test("alternatives search is admitted only after consent and may use deferred-tool discovery", async () => {
  const h = harness();
  await assert.rejects(h.call("WebFetch", { url: "https://example.com" }), /Finish router/);
  await h.draft(true);
  assert.equal(h.guard.stage, "research");
  await h.call("ToolSearch", { query: "WebSearch" });
  const content = body(5) + "\n## Alternatives Considered\nResearch status: Retrieved sources.\n\n- Name: Example\n  Source: https://example.com\n  Evidence: Example supports English and Polish.\n\nFeature gaps: Not assessed.\n";
  await assert.rejects(h.call("Write", { file_path: "goal-and-requirements.md", content }), /source evidence/);
  await h.call("WebFetch", { url: "https://example.com" }, { status: 503, finalUrl: "https://example.com", result: "Example supports English and Polish." });
  await assert.rejects(h.call("Write", { file_path: "goal-and-requirements.md", content }), /source evidence/);
  await h.call("WebFetch", { url: "https://example.com" }, { status: 200, finalUrl: "https://example.com", result: "Example supports English and Polish." });
  await h.call("Write", { file_path: "goal-and-requirements.md", content });
  assert.equal(h.guard.stage, "review");
});

test("stage projection retains public-product depth without adding a second state owner", async () => {
  const h = harness(); await h.start();
  assert.match(h.guard.instruction(), /personal tools concise/);
  h.guard.section = 2;
  assert.match(h.guard.instruction(), /jobs to be done/);
  h.guard.section = 3;
  assert.match(h.guard.instruction(), /testable success conditions/);
  assert.match(h.guard.instruction(), /before saving/);
});


test("explicit personal depth stays light and a public-product correction can grow it", async () => {
  assert.equal(interviewDepth("I want to build a tiny app"), "light");
  assert.equal(interviewDepth("I want to build a public product"), "full");
  assert.equal(interviewDepth("I want to build an app"), "adaptive");
  const h = harness("I want to build a tiny desktop app"); await h.start();
  assert.match(h.guard.instruction(), /light personal spec/);
  assert.doesNotMatch(h.guard.instruction(), /Explain positioning/);
  await h.ask("Overview", "Actually this is a public product for three roles.");
  await h.call("SpecCreate", { file_path: "goal-and-requirements.md", id: "plants", type: "goal-and-requirements", status: "draft" });
  await h.call("Read", { file_path: "goal-and-requirements.md" });
  await h.call("Write", { file_path: "goal-and-requirements.md", content: body(1) + corrections("Actually this is a public product for three roles.") });
  assert.match(h.guard.instruction(), /public-product PRD/);
  assert.match(h.guard.instruction(), /measurable goals/);
});

test("research has an explicit user escape even with no working web tools", async () => {
  const h = harness(); await h.draft(true);
  const q = h.question("Research", "Research is unavailable. Continue without research?");
  q.questions[0]!.options = [{ label: "Continue without research", description: "Save the failure honestly" }, { label: "Keep researching", description: "Try another source" }, { label: STOP_INTERVIEW, description: "Stop" }];
  await h.call("AskUserQuestion", q, { questions: q.questions, answers: { [q.questions[0]!.question]: "Continue without research" } });
  await h.call("Write", { file_path: "goal-and-requirements.md", content: body(5) + "\n## Alternatives Considered\nResearch status: Skipped by user.\nNo verified shortlist was produced.\n" });
  assert.equal(h.guard.stage, "review");
});

test("a disclaimer cannot admit source-contradicted comparison prose", async () => {
  const h = harness(); await h.draft(true);
  await h.call("WebFetch", { url: "https://example.com" }, { status: 200, finalUrl: "https://example.com", result: "Example supports English and Polish." });
  await assert.rejects(h.call("Write", { file_path: "goal-and-requirements.md", content: body(5) + "\n## Alternatives Considered\nExample lacks multilingual support: https://example.com\nComparative gaps are unverified.\n" }), /evidence|format|source/i);
});

test("a model paraphrase cannot silently drop the user's exact correction", async () => {
  const h = harness(); await h.start(); await h.ask("Overview", "Actually my roommate shares the plants; record who last watered each plant.");
  await h.call("SpecCreate", { file_path: "goal-and-requirements.md", id: "plants", type: "goal-and-requirements", status: "draft" });
  await h.call("Read", { file_path: "goal-and-requirements.md" });
  await assert.rejects(h.call("Write", { file_path: "goal-and-requirements.md", content: body(1) }), /correction/i);
});

test("blank or annotated research choices cannot authorize a skip", async () => {
  const h = harness(); await h.draft(true);
  const q = h.question("Research", "The backend failed. Continue?");
  q.questions[0]!.options = ["Continue without research", "Keep researching", STOP_INTERVIEW].map(label => ({ label, description: label }));
  for (const answer of ["", "Continue without research"]) {
    await h.call("AskUserQuestion", q, { questions: q.questions, answers: { [q.questions[0]!.question]: answer }, annotations: { [q.questions[0]!.question]: { notes: "Actually keep trying" } } });
    assert.equal(h.guard.stage, "research");
  }
});

test("correction remains required on later saves and changed bytes cannot be overwritten", async () => {
  const h = harness(); await h.start(); const correction = "My roommate shares watering.";
  await h.ask("Overview", correction);
  await h.call("SpecCreate", { file_path: "goal-and-requirements.md", id: "plants", type: "goal-and-requirements", status: "draft" });
  await h.call("Read", { file_path: "goal-and-requirements.md" });
  const first = body(1) + corrections(correction);
  await h.call("Write", { file_path: "goal-and-requirements.md", content: first });
  await h.ask("Problem");
  await assert.rejects(h.call("Write", { file_path: "goal-and-requirements.md", content: body(2) }), /correction/);
  const lease = await h.guard.admit("Write", { file_path: "goal-and-requirements.md", content: body(2) + corrections(correction) }, "turn");
  assert.throws(() => lease!.verifyReadContent("/project/goal-and-requirements.md", first + "external change"), /changed/);
  lease!.release();
});


test("typographic Non-Goals heading is the same required subject", async () => {
  const h = harness(); await h.draft(true);
  const text = body(5).replace("## Non-Goals", "## Non‑Goals") + "\n## Alternatives Considered\nResearch status: Retrieved sources.\n- Name: Example\n  Source: https://example.com\n  Evidence: Example supports English and Polish.\nFeature gaps: Not assessed.\n";
  await h.call("WebFetch", { url: "https://example.com" }, { status: 200, finalUrl: "https://example.com", result: "Example supports English and Polish." });
  await h.call("Write", { file_path: "goal-and-requirements.md", content: text });
  assert.equal(h.guard.stage, "review");
});
