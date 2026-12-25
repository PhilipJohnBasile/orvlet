// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test tests/lesson-sessions-row1534.test.ts
// specs/lesson-sessions.md: the teacher's Mac (real lesson service on a temporary project and data
// root, real LAN relay controller on loopback) with two pinned learner clients on different tracks
// and a pinned observer. Who sees each input, answer and summary; differentiated practice; provisional
// source-linked feedback; revision, delayed answers, revocation, cancellation, reconnect, restart and
// deletion; nothing outside the lesson is reachable.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createLessonService } from "../packages/services/src/lessons/lessonService.ts";
import { RelayClient, startRelay } from "./lan-relay-harness.ts";

const FRACTIONS = "# Fractions\nTo add fractions with the same denominator, add the numerators and keep the denominator.\nHalf of a half is one quarter.\n";
const PRIVATE_NOTE = "my private diary entry";

async function teacherMac(t: TestContext, reuse?: { dataRoot: string; project: string }) {
  const dataRoot = reuse?.dataRoot ?? (await mkdtemp(join(tmpdir(), "lesson-row1534-data-")));
  const project = reuse?.project ?? (await mkdtemp(join(tmpdir(), "lesson-row1534-project-")));
  if (!reuse) {
    t.after(() => rm(dataRoot, { recursive: true, force: true }));
    t.after(() => rm(project, { recursive: true, force: true }));
    await mkdir(join(project, "materials"), { recursive: true });
    await writeFile(join(project, "materials/fractions.md"), FRACTIONS);
    await writeFile(join(project, "secret.md"), "teacher's private planning\n");
  }
  const lessons = createLessonService({ dataRoot: () => dataRoot });
  const relay = await startRelay(t, "lesson", (request) => lessons.handleMember(request));
  return { dataRoot, project, lessons, relay, ref: { workspacePath: project } };
}

async function seededLesson(mac: Awaited<ReturnType<typeof teacherMac>>) {
  let view = await mac.lessons.createLesson({ ...mac.ref, title: "Adding fractions", teacherName: "Ms. Rivera" });
  const lessonId = view.lesson.id;
  const ref = { ...mac.ref, lessonId };
  view = await mac.lessons.addMaterial({ ...ref, path: "materials/fractions.md", title: "Fractions notes" });
  const materialId = view.lesson.materials[0]!.id;
  const quote = "add the numerators and keep the denominator";
  await mac.lessons.saveTrack({
    ...ref,
    track: { id: "foundation", name: "Foundation", goal: "Add fractions with equal denominators.", items: [{ id: "f1", prompt: "What is 1/4 + 2/4?", answer: "3/4", acceptable: ["three quarters"], source: { materialId, quote } }] },
  });
  view = await mac.lessons.saveTrack({
    ...ref,
    track: { id: "extension", name: "Extension", goal: "Reason about parts of parts.", items: [{ id: "e1", prompt: "What is half of a half?", answer: "1/4", acceptable: ["one quarter"], source: { materialId, quote: "Half of a half is one quarter." } }] },
  });
  const ana = await mac.lessons.addRosterEntry({ ...ref, name: "Ana", role: "learner", trackId: "foundation" });
  const ben = await mac.lessons.addRosterEntry({ ...ref, name: "Ben", role: "learner", trackId: "extension" });
  const obs = await mac.lessons.addRosterEntry({ ...ref, name: "Mr. Okafor", role: "observer" });
  const refs = obs.refs;
  const join = async (entryId: string, name: string) => {
    const client = new RelayClient(await mac.relay.invite(refs[entryId]!, name));
    await client.join();
    return client;
  };
  return { ref, lessonId, materialId, entries: { ana: ana.entryId, ben: ben.entryId, observer: obs.entryId }, refs, join, revision: obs.lesson.revision };
}

test("enrollment shows who sees what; learners get their own track without the answer key", async (t) => {
  const mac = await teacherMac(t);
  const lesson = await seededLesson(mac);
  const ana = await lesson.join(lesson.entries.ana, "Ana");
  const ben = await lesson.join(lesson.entries.ben, "Ben");
  const anaView = await ana.get("view");
  const text = JSON.stringify(anaView);
  assert.ok(!text.includes("3/4") && !text.includes("three quarters"), "the answer key is never sent");
  assert.equal((anaView.track as { name: string }).name, "Foundation");
  assert.deepEqual((anaView.track as { items: Array<{ id: string }> }).items.map((item) => item.id), ["f1"]);
  const scope = (anaView.scope as { text: string[] }).text;
  assert.ok(scope[0]!.includes("Ms. Rivera (teacher) sees your answers"));
  assert.ok(scope[1]!.includes("Mr. Okafor (observer) see only your progress counts"));
  assert.ok(scope[2]!.includes("other Orvlet tasks, chats, files, memory or screen"));
  assert.equal(((await ben.get("view")).track as { name: string }).name, "Extension", "practice is differentiated per learner");
  const material = await ana.get(`material?id=${lesson.materialId}`);
  assert.equal(material.content, FRACTIONS);
  // Nothing outside the lesson has a route.
  for (const path of ["tasks", "files", "material?id=../secret.md", "view/../tasks"]) {
    assert.equal(await ana.status(() => ana.get(path)), 404, path);
  }
});

test("answers get provisional, source-linked feedback; the teacher sees answers, the observer only counts, peers nothing", async (t) => {
  const mac = await teacherMac(t);
  const lesson = await seededLesson(mac);
  const ana = await lesson.join(lesson.entries.ana, "Ana");
  const ben = await lesson.join(lesson.entries.ben, "Ben");
  const observer = await lesson.join(lesson.entries.observer, "Mr. Okafor");
  assert.equal(await ana.status(() => ana.post("submit", { itemId: "e1", answer: "1/4", lessonRevision: lesson.revision })), 404, "another track's item is not Ana's");
  const wrong = await ana.post("submit", { itemId: "f1", answer: "3/8", lessonRevision: lesson.revision });
  const first = (wrong.progress as Array<{ feedback: { kind: string; provisional: boolean; source: { quote: string; path: string } } }>)[0]!;
  assert.equal(first.feedback.kind, "different");
  assert.equal(first.feedback.provisional, true);
  assert.equal(first.feedback.source.path, "materials/fractions.md");
  assert.ok(FRACTIONS.includes(first.feedback.source.quote), "the cited passage is in the material");
  assert.match(String(wrong.provisionalNote), /not a grade or a judgment of ability/u);
  const right = await ana.post("submit", { itemId: "f1", answer: "Three quarters.", lessonRevision: lesson.revision });
  assert.equal((right.summary as { matched: number }).matched, 1);

  const teacher = await mac.lessons.getLesson(lesson.ref);
  assert.deepEqual(teacher.lesson.progress.map((entry) => entry.answer), ["3/8", "Three quarters."], "the teacher oversees every answer");
  const observed = await observer.get("view");
  const observedText = JSON.stringify(observed);
  assert.ok(!observedText.includes("3/8") && !observedText.includes("Three quarters"), "observers never see answers");
  assert.deepEqual((observed.summaries as Array<{ name: string; attempted: number; matched: number }>).map((s) => [s.name, s.attempted, s.matched]), [["Ana", 1, 1], ["Ben", 0, 0]]);
  assert.equal(await observer.status(() => observer.post("submit", { itemId: "f1", answer: "x", lessonRevision: lesson.revision })), 403);
  assert.equal(await observer.status(() => observer.get(`material?id=${lesson.materialId}`)), 404);
  const benText = JSON.stringify(await ben.get("view"));
  assert.ok(!benText.includes("Three quarters") && !benText.includes("Ana"), "a learner never sees another learner");
  // A teacher's note reaches only that learner.
  const progressId = teacher.lesson.progress[1]!.id;
  const noted = await mac.lessons.setTeacherNote({ ...lesson.ref, progressId, note: "Nice use of words." });
  assert.deepEqual(noted.notify, [lesson.refs[lesson.entries.ana]]);
  assert.ok(JSON.stringify(await ana.get("view")).includes("Nice use of words."));
  assert.ok(!JSON.stringify(await ben.get("view")).includes("Nice use of words."));
  assert.ok(!JSON.stringify(await observer.get("view")).includes("Nice use of words."));
  // The submission carries only the answer; private practice elsewhere never enters the lesson.
  assert.ok(!JSON.stringify((await mac.lessons.getLesson(lesson.ref)).lesson).includes(PRIVATE_NOTE));
});

test("a revised lesson refuses delayed answers to the old revision and keeps earlier answers marked", async (t) => {
  const mac = await teacherMac(t);
  const lesson = await seededLesson(mac);
  const ana = await lesson.join(lesson.entries.ana, "Ana");
  await ana.post("submit", { itemId: "f1", answer: "3/4", lessonRevision: lesson.revision });
  const before = await ana.get("events");
  const revised = await mac.lessons.saveTrack({
    ...lesson.ref,
    track: {
      id: "foundation",
      name: "Foundation",
      goal: "Add fractions with equal denominators.",
      items: [{ id: "f1", prompt: "What is 2/5 + 1/5?", answer: "3/5", acceptable: [], source: { materialId: lesson.materialId, quote: "add the numerators and keep the denominator" } }],
    },
  });
  assert.equal(revised.lesson.revision, lesson.revision + 1);
  await mac.relay.controller.notify(7, { feature: "lesson", refs: Object.values(lesson.refs) });
  const after = await ana.get(`events?after=${before.version as number}`);
  assert.ok((after.version as number) > (before.version as number), "learners are told the lesson changed");
  const delayed = await ana.status(() => ana.post("submit", { itemId: "f1", answer: "3/5", lessonRevision: lesson.revision }));
  assert.equal(delayed, 409, "an answer built on the old revision is refused");
  const view = await ana.get("view");
  assert.equal((view.progress as Array<{ earlierRevision: boolean }>)[0]!.earlierRevision, true);
  assert.equal((view.summary as { attempted: number; earlierRevision: number }).attempted, 0);
  assert.equal((view.summary as { earlierRevision: number }).earlierRevision, 1);
  const fresh = await ana.post("submit", { itemId: "f1", answer: "3/5", lessonRevision: lesson.revision + 1 });
  assert.equal((fresh.summary as { matched: number }).matched, 1);
  // A passage that is not in the material cannot be cited.
  await assert.rejects(
    mac.lessons.saveTrack({ ...lesson.ref, track: { id: "extension", name: "Extension", goal: "x", items: [{ id: "e1", prompt: "p", answer: "a", acceptable: [], source: { materialId: lesson.materialId, quote: "not in the notes" } }] } }),
    /cited passage/u,
  );
});

test("revocation and cancellation end access at once; earlier progress stays with the teacher", async (t) => {
  const mac = await teacherMac(t);
  const lesson = await seededLesson(mac);
  const ana = await lesson.join(lesson.entries.ana, "Ana");
  const ben = await lesson.join(lesson.entries.ben, "Ben");
  await ben.post("submit", { itemId: "e1", answer: "one quarter", lessonRevision: lesson.revision });
  const revoked = await mac.lessons.revokeRosterEntry({ ...lesson.ref, entryId: lesson.entries.ben });
  await mac.relay.controller.revoke(7, { feature: "lesson", refs: revoked.revoke });
  assert.equal(await ben.status(() => ben.get("view")), 401);
  // Even an unrevoked token of a revoked entry is refused by the owner (the Local Host decides).
  const benAgain = new RelayClient(await mac.relay.invite(lesson.refs[lesson.entries.ben]!, "Ben"));
  await benAgain.join();
  assert.equal(await benAgain.status(() => benAgain.get("view")), 401);
  assert.equal((await mac.lessons.getLesson(lesson.ref)).lesson.progress.filter((entry) => entry.learnerId === lesson.entries.ben).length, 1);
  const cancelled = await mac.lessons.cancelLesson(lesson.ref);
  assert.equal(cancelled.lesson.status, "cancelled");
  assert.equal(await ana.status(() => ana.get("view")), 410);
  assert.equal(await ana.status(() => ana.get("view")), 401, "the relay dropped the token with the owner's answer");
});

test("reconnect, restart and deletion: progress survives a restart and a re-issued code; deletion removes it", async (t) => {
  const first = await teacherMac(t);
  const lesson = await seededLesson(first);
  const ana = await lesson.join(lesson.entries.ana, "Ana");
  await ana.post("submit", { itemId: "f1", answer: "3/4", lessonRevision: lesson.revision });
  // Reconnect: a dropped long poll resumes with the same token.
  const abort = new AbortController();
  const dropped = ana.get("events?after=1", abort.signal).catch(() => "dropped");
  abort.abort();
  assert.equal(await dropped, "dropped");
  assert.equal(((await ana.get("view")).summary as { attempted: number }).attempted, 1);
  await first.relay.controller.shutdown();

  const second = await teacherMac(t, { dataRoot: first.dataRoot, project: first.project });
  const restored = await second.lessons.getLesson(lesson.ref);
  assert.equal(restored.lesson.progress.length, 1, "progress survived the restart");
  assert.equal(await ana.status(() => ana.get("view")), 0, "the old listener is gone");
  const back = new RelayClient(await second.relay.invite(restored.refs[lesson.entries.ana]!, "Ana"));
  await back.join();
  assert.equal(((await back.get("view")).summary as { matched: number }).matched, 1, "the same roster entry continues");
  const deleted = await second.lessons.deleteLesson(lesson.ref);
  await second.relay.controller.revoke(7, { feature: "lesson", refs: deleted.revoke });
  assert.equal(await back.status(() => back.get("view")), 401);
  await assert.rejects(access(join(first.dataRoot, "lessons", `${lesson.lessonId}.json`)));
  await assert.rejects(second.lessons.getLesson(lesson.ref), /no such lesson/u);
});

test("another project's lessons are not visible and remote workspaces are refused", async (t) => {
  const mac = await teacherMac(t);
  const lesson = await seededLesson(mac);
  await assert.rejects(mac.lessons.getLesson({ workspacePath: "/somewhere/else", lessonId: lesson.lessonId }), /no such lesson/u);
  assert.equal((await mac.lessons.listLessons({ workspacePath: "/somewhere/else" })).lessons.length, 0);
  await assert.rejects(mac.lessons.listLessons({ workspacePath: mac.project, workspaceIdentity: `remote:ssh:box:22:me:${mac.project}` }), /project on this Mac/u);
});
