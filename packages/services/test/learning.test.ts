// Run with: pnpm exec tsx --test packages/services/test/learning.test.ts
// Guided study on the Local Host (specs/guided-study.md): the learner calibration file, its delivery
// in the Study output style and the refresh of open Study tasks.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  LEARNER_MAX_CORRECTIONS,
  STUDY_OUTPUT_STYLE_ID,
  STUDY_PROMPT_MAX_CHARS,
  STUDY_STYLE_PROMPT,
  studyPromptWithCalibration,
  studyTurnReminder,
} from "@orvlet/shared/learning";
import { createLearnerProfileStore } from "../src/learning/learnerProfileStore.js";
import { createDeckStore } from "../src/learning/deckStore.js";
import { createLearningService } from "../src/learning/learningService.js";
import { createOutputStyleService } from "../src/output-styles/outputStyleService.js";

async function withRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-learning-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function studyHost(root: string, applied: Array<{ taskId: string; prompt: string | null; reminder?: string | null }> = []) {
  const profiles = createLearnerProfileStore(() => root);
  const styles = createOutputStyleService({
    homeDir: () => root,
    readDefaultStyleId: async () => undefined,
    applyToOpenTask: async (ref, style) => {
      applied.push({ taskId: ref.taskId, prompt: style?.prompt ?? null, reminder: style?.reminder ?? null });
      return { applied: ref.taskId !== "closed-task" };
    },
    personalizePrompt: async (style) =>
      style.id === STUDY_OUTPUT_STYLE_ID ? studyPromptWithCalibration(style.prompt, await profiles.read()) : undefined,
    personalizeReminder: async (style) => (style.id === STUDY_OUTPUT_STYLE_ID ? studyTurnReminder(await profiles.read()) : undefined),
  });
  let clock = 1_000;
  const learning = createLearningService({
    profiles,
    decks: createDeckStore(() => root),
    plansRoot: () => root,
    refreshStudyTasks: () => styles.refreshPersonalizedStyle(STUDY_OUTPUT_STYLE_ID),
    now: () => ++clock,
  });
  return { profiles, styles, learning };
}

test("an uncalibrated Study task is asked to calibrate; a saved calibration survives a new Host", async () => {
  await withRoot(async (root) => {
    const first = studyHost(root);
    const ref = { taskId: "task-1", workspacePath: "/work/a" };
    await first.styles.setTaskOutputStyle({ ...ref, styleId: STUDY_OUTPUT_STYLE_ID });
    const before = await first.styles.resolveForSession("task-1", ref);
    assert.equal(before?.name, "Study");
    assert.match(before!.prompt, /has not calibrated yet/u);
    assert.ok(before!.prompt.startsWith(STUDY_STYLE_PROMPT));

    const saved = await first.learning.saveLearnerProfile({
      level: "new",
      goal: "  Pass the\nalgebra exam  ",
      hintStyle: "step-by-step",
      reveal: "on-request",
    });
    assert.equal(saved.profile?.goal, "Pass the algebra exam");
    const info = await stat(saved.path);
    assert.equal(info.mode & 0o777, 0o600);

    // A new Host process (restart) reads the same file.
    const second = studyHost(root);
    assert.deepEqual((await second.learning.getLearnerProfile()).profile, saved.profile);
    const after = await second.styles.resolveForSession("task-1", ref);
    assert.match(after!.prompt, /Level: Just starting\./u);
    assert.match(after!.prompt, /Goal: Pass the algebra exam/u);
    assert.match(after!.prompt, /Preferred hints: Step by step\./u);
    assert.match(after!.prompt, /only when the learner explicitly asks/u);
  });
});

test("a correction reaches open Study tasks for their next turn, and other tasks are left alone", async () => {
  await withRoot(async (root) => {
    const applied: Array<{ taskId: string; prompt: string | null }> = [];
    const host = studyHost(root, applied);
    const study = { taskId: "study-task", workspacePath: "/work/a", workspaceIdentity: " id-a " };
    const plain = { taskId: "plain-task", workspacePath: "/work/a" };
    const closed = { taskId: "closed-task", workspacePath: "/work/b" };
    await host.styles.setTaskOutputStyle({ ...study, styleId: STUDY_OUTPUT_STYLE_ID });
    await host.styles.setTaskOutputStyle({ ...closed, styleId: STUDY_OUTPUT_STYLE_ID });
    await host.styles.setTaskOutputStyle({ ...plain, styleId: "concise" });
    applied.length = 0;

    const change = await host.learning.addLearnerCorrection({ text: "I already know the chain rule" });
    assert.equal(change.appliedToOpenTasks, 1, "only the open Study task took it");
    assert.deepEqual(applied.map((entry) => entry.taskId).sort(), ["closed-task", "study-task"]);
    assert.ok(applied.every((entry) => entry.prompt?.includes("- I already know the chain rule")));
    // A correction shapes later practice too, not only hints (v289).
    assert.ok(applied.every((entry) => entry.prompt?.includes("Apply them to every later hint, practice problem and lesson card")));
    // ...and rides on every Study turn's reminder, next to the learner's message.
    assert.ok(applied.every((entry) => entry.reminder?.includes("including any hint, practice problem or lesson card:\n- I already know the chain rule")));

    // Switching the study task away from Study stops later refreshes for it; the conversation is the
    // runtime's and is untouched by a style change.
    await host.styles.setTaskOutputStyle({ ...study, styleId: null });
    applied.length = 0;
    await host.learning.removeLearnerCorrection({ id: change.profile!.corrections[0]!.id });
    assert.deepEqual(applied.map((entry) => entry.taskId), ["closed-task"]);
    assert.ok(!applied[0]!.prompt!.includes("chain rule"));
    assert.match(applied[0]!.reminder!, /^Study rules for this reply: if the learner gave an answer, check it first/u, "the rules stay");
    assert.ok(!applied[0]!.reminder!.includes("chain rule"), "a removed correction leaves the reminder");
  });
});

test("reset deletes the calibration and Study goes back to asking", async () => {
  await withRoot(async (root) => {
    const host = studyHost(root);
    const saved = await host.learning.saveLearnerProfile({ level: "confident", goal: "", hintStyle: "nudge", reveal: "after-attempt" });
    await host.learning.resetLearnerProfile();
    await assert.rejects(stat(saved.path), { code: "ENOENT" });
    assert.equal((await host.learning.getLearnerProfile()).profile, null);
    const ref = { taskId: "t", workspacePath: "/w" };
    await host.styles.setTaskOutputStyle({ ...ref, styleId: STUDY_OUTPUT_STYLE_ID });
    assert.match((await host.styles.resolveForSession("t", ref))!.prompt, /has not calibrated yet/u);
  });
});

test("invalid input is refused and an unreadable file is preserved", async () => {
  await withRoot(async (root) => {
    const host = studyHost(root);
    await assert.rejects(
      host.learning.saveLearnerProfile({ level: "expert", goal: "", hintStyle: "nudge", reveal: "on-request" } as never),
      /unknown choice/u,
    );
    await assert.rejects(host.learning.saveLearnerProfile({ level: "new", goal: "x".repeat(301), hintStyle: "nudge", reveal: "on-request" }));
    await assert.rejects(host.learning.addLearnerCorrection({ text: "   " }), /1 to 300/u);
    await assert.rejects(host.learning.addLearnerCorrection({ text: "y".repeat(301) }), /1 to 300/u);
    await assert.rejects(host.learning.removeLearnerCorrection({ id: "missing" }), /no longer exists/u);
    const path = host.profiles.path();
    await mkdir(join(root, "learning"), { recursive: true });
    await writeFile(path, "{not json");
    await assert.rejects(host.learning.getLearnerProfile(), /preserved/u);
    await assert.rejects(host.learning.addLearnerCorrection({ text: "ok" }), /preserved/u);
    assert.equal(await readFile(path, "utf8"), "{not json");
  });
});

test("corrections are bounded and the Study prompt stays within the protocol limit", async () => {
  await withRoot(async (root) => {
    const host = studyHost(root);
    await host.learning.saveLearnerProfile({ level: "basics", goal: "g".repeat(300), hintStyle: "worked-example", reveal: "on-request" });
    for (let index = 0; index < LEARNER_MAX_CORRECTIONS + 3; index++) {
      await host.learning.addLearnerCorrection({ text: `${index} ${"c".repeat(290)}` });
    }
    const profile = (await host.learning.getLearnerProfile()).profile!;
    assert.equal(profile.corrections.length, LEARNER_MAX_CORRECTIONS);
    assert.ok(profile.corrections[0]!.text.startsWith("3 "), "the oldest were dropped");
    const prompt = studyPromptWithCalibration(STUDY_STYLE_PROMPT, profile);
    assert.ok(prompt.length <= STUDY_PROMPT_MAX_CHARS);
    assert.match(prompt, new RegExp(`${LEARNER_MAX_CORRECTIONS + 2} c+`, "u"), "the newest correction is kept");
  });
});

test("Remember my last message stores the latest learner message, tied to it, and survives a restart until deleted", async () => {
  await withRoot(async (root) => {
    const messages: Array<Record<string, unknown>> = [
      { id: "m1", role: "user", content: "Help me solve 3x + 5 = 20.", timestamp: 10 },
      { id: "m2", role: "assistant", content: "What do you already know?", timestamp: 11 },
      // A dictated utterance cut off mid-sentence, then the learner's corrected progress.
      { id: "m3", role: "user", content: "I already finished step one, no wait", timestamp: 12 },
      { id: "m4", role: "user", content: "  Sorry. I finished step\ntwo already: 3x = 15.  ", timestamp: 13 },
      { id: "m5", role: "user", content: "Context restored", timestamp: 14, syntheticTimeline: { kind: "divider" } },
      { id: "m6", role: "assistant", content: "Great, what is the next step?", timestamp: 15 },
    ];
    const reads: unknown[] = [];
    const tasks = {
      getTaskSnapshot: async (params: unknown) => {
        reads.push(params);
        return { messages } as never;
      },
    };
    const host = () => {
      const base = studyHost(root);
      return createLearningService({ profiles: base.profiles, decks: createDeckStore(() => root), plansRoot: () => root, tasks, now: () => 5_000 });
    };
    const ref = { workspacePath: "/work/a", taskId: "study-task" };
    await host().saveLearnerProfile({ level: "new", goal: "Pass the algebra exam", hintStyle: "step-by-step", reveal: "on-request" });
    const change = await host().rememberLatestUtterance(ref);
    assert.deepEqual(reads.at(-1), { workspacePath: "/work/a", taskId: "study-task", clientMode: "desktop-continuous" });
    assert.equal(change.profile?.goal, "Pass the algebra exam", "the goal is kept");
    assert.deepEqual(
      change.profile?.corrections.map(({ text, source }) => ({ text, source })),
      [{ text: "Sorry. I finished step two already: 3x = 15.", source: { taskId: "study-task", messageId: "m4", sentAt: 13 } }],
    );
    await assert.rejects(host().rememberLatestUtterance(ref), /already remembered/u);

    // A fresh Host (restart) reads it, and the Study prompt carries it.
    const restarted = (await host().getLearnerProfile()).profile!;
    assert.equal(restarted.corrections[0]?.source?.messageId, "m4");
    assert.match(studyPromptWithCalibration(STUDY_STYLE_PROMPT, restarted), /- Sorry\. I finished step two already: 3x = 15\./u);

    // A newer message replaces nothing on its own; it is added after, and newer wins.
    messages.push({ id: "m7", role: "user", content: "Actually I am on step three.", timestamp: 16 });
    const second = await host().rememberLatestUtterance(ref);
    assert.deepEqual(second.profile?.corrections.map((entry) => entry.text), ["Sorry. I finished step two already: 3x = 15.", "Actually I am on step three."]);

    // Deleting it is read back by another fresh Host.
    await host().removeLearnerCorrection({ id: second.profile!.corrections[0]!.id });
    assert.deepEqual((await host().getLearnerProfile()).profile?.corrections.map((entry) => entry.text), ["Actually I am on step three."]);

    await assert.rejects(host().rememberLatestUtterance({ ...ref, workspaceIdentity: "remote:host-1" }), /local projects only/u);
    await assert.rejects(host().rememberLatestUtterance({ ...ref, taskId: "../x" }), /task is required/u);
    messages.push({ id: "m8", role: "user", content: "z".repeat(301), timestamp: 17 });
    await assert.rejects(host().rememberLatestUtterance(ref), /longer than 300/u);
    messages.length = 0;
    await assert.rejects(host().rememberLatestUtterance(ref), /no message from you/u);
    const noHistory = createLearningService({ profiles: createLearnerProfileStore(() => root), decks: createDeckStore(() => root), plansRoot: () => root });
    await assert.rejects(noHistory.rememberLatestUtterance(ref), /cannot read task history/u);
  });
});
