// Run with: pnpm exec tsx --test packages/services/test/learningPlans.test.ts
// Learning and application plans on the Local Host (specs/guided-study.md, "Learning plans"):
// persistence, corrections, conflicts, reviewed suggestions and the explicit calendar export.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { planCalendarText, reviewPlan, type PlanItemInput } from "@orvlet/shared/learning-plans";
import { createPlanService } from "../src/learning/planService.js";

const TODAY = "2026-10-10";
/** The .ics text with folded lines joined and escapes removed, for content checks. */
const unfold = (text: string) => text.replace(/\r\n /gu, "").replace(/\\([;,\\])/gu, "$1").replace(/\\n/gu, "\n");

async function withRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-plans-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const deadline = (id: string, title: string, due: string, extra: Partial<PlanItemInput> = {}): PlanItemInput => ({
  id,
  kind: "deadline",
  title,
  due,
  dateState: "confirmed",
  ...extra,
});

async function synthetic(root: string) {
  let clock = 1_000;
  const service = createPlanService({ dataRoot: () => root, now: () => (clock += 10) });
  const project = { workspacePath: "/work/applications", today: TODAY };
  const plan = await service.createPlan({ ...project, title: "College applications 2027" });
  const ref = { ...project, planId: plan.id };
  await service.savePlanTarget({ ...ref, target: { id: "north", name: "North State University" } });
  await service.savePlanTarget({ ...ref, target: { id: "lake", name: "Lake College" } });
  await service.savePlanGoal({ ...ref, goal: { id: "goal-1", text: "Finish calculus before applying", done: false } });
  await service.savePlanItem({
    ...ref,
    item: deadline("north-ea", "Early action application", "2026-11-01", {
      target: "north",
      source: { label: "North admissions page", reference: "https://admissions.north.example/dates", checkedOn: "2026-10-01" },
    }),
  });
  await service.savePlanItem({ ...ref, item: deadline("north-ea-2", "Early action application", "2026-11-15", { target: "north", source: { label: "Counselor email", checkedOn: "2026-10-05" } }) });
  await service.savePlanItem({ ...ref, item: { id: "essay", kind: "requirement", title: "Personal essay final draft", due: "2026-11-20", dateState: "unverified", target: "north" } });
  await service.savePlanItem({ ...ref, item: deadline("lake-app", "Regular application", "2027-01-15", { target: "lake" }) });
  await service.savePlanItem({ ...ref, item: { id: "aid", kind: "aid", title: "Financial aid form", dateState: "unavailable", target: "lake" } });
  await service.savePlanItem({ ...ref, item: { id: "waiver", kind: "fee-waiver", title: "Application fee waiver request", due: "2026-12-01", dateState: "confirmed", target: "lake", dependsOn: ["lake-app"] } });
  return { service, project, ref, planId: plan.id };
}

test("a synthetic plan persists privately and reopens with its conflicts and gaps", async () => {
  await withRoot(async (root) => {
    const { ref, planId } = await synthetic(root);
    const file = join(root, "learning", "plans", `${planId}.json`);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    const reopened = createPlanService({ dataRoot: () => root });
    const plan = await reopened.getPlan(ref);
    assert.deepEqual(plan.targets.map((entry) => entry.name), ["North State University", "Lake College"]);
    assert.equal(plan.items.length, 6);
    const kinds = plan.issues.map((issue) => issue.kind).sort();
    assert.deepEqual(kinds, ["before-prerequisite", "conflicting-deadline", "date-unavailable"]);
    const conflict = plan.issues.find((issue) => issue.kind === "conflicting-deadline")!;
    assert.deepEqual(conflict.items.sort(), ["north-ea", "north-ea-2"]);
    assert.match(conflict.detail, /North State University: "Early action application" has different dates \(2026-11-01, 2026-11-15\)/u);
    assert.match(plan.issues.find((issue) => issue.kind === "before-prerequisite")!.detail, /fee waiver request" \(2026-12-01\) is due before its prerequisite "Regular application" \(2027-01-15\)/u);
    assert.deepEqual((await reopened.listPlans({ workspacePath: "/work/applications" })).plans.map((entry) => entry.title), ["College applications 2027"]);
    assert.deepEqual((await reopened.listPlans({ workspacePath: "/work/other" })).plans, [], "another project sees nothing");
    await assert.rejects(reopened.getPlan({ workspacePath: "/work/other", planId }), /no such plan/u);
    await assert.rejects(reopened.getPlan({ workspacePath: "/work/applications", workspaceIdentity: "remote:x", planId }), /local projects only/u);
  });
});

test("a corrected deadline keeps its history and resolves the conflict only when the user confirms one date", async () => {
  await withRoot(async (root) => {
    const { service, ref } = await synthetic(root);
    let plan = await service.savePlanItem({
      ...ref,
      item: deadline("north-ea", "Early action application", "2026-11-15", {
        target: "north",
        source: { label: "North admissions page", reference: "https://admissions.north.example/dates", checkedOn: "2026-10-09" },
      }),
    });
    const item = plan.items.find((entry) => entry.id === "north-ea")!;
    assert.deepEqual(item.corrections.map((entry) => [entry.field, entry.from, entry.to]), [
      ["due", "2026-11-01", "2026-11-15"],
      ["source", JSON.stringify({ label: "North admissions page", reference: "https://admissions.north.example/dates", checkedOn: "2026-10-01" }), JSON.stringify({ label: "North admissions page", reference: "https://admissions.north.example/dates", checkedOn: "2026-10-09" })],
    ]);
    assert.equal(item.revision, 1, "a date change is a calendar change");
    assert.equal(plan.issues.some((issue) => issue.kind === "conflicting-deadline"), false, "the same date is no longer a conflict");
    plan = await service.setPlanItemStatus({ ...ref, itemId: "north-ea-2", status: "cancelled" });
    plan = await service.savePlanItem({ ...ref, item: { id: "aid", kind: "aid", title: "Financial aid form", dateState: "unverified", due: "2027-02-01", target: "lake" } });
    assert.equal(plan.issues.some((issue) => issue.kind === "date-unavailable"), false);
    await assert.rejects(service.savePlanItem({ ...ref, item: { id: "x", kind: "task", title: "t", dateState: "confirmed" } }), /Give the date, or mark it unavailable/u);
    await assert.rejects(service.savePlanItem({ ...ref, item: { id: "x", kind: "task", title: "t", dateState: "unavailable", due: "2026-01-01" } }), /unavailable date has no due date/u);
    await assert.rejects(service.savePlanItem({ ...ref, item: deadline("x", "t", "2026-02-30") }), /real date/u);
    await assert.rejects(service.savePlanItem({ ...ref, item: deadline("x", "t", "2026-02-01", { target: "nowhere" }) }), /does not have/u);
  });
});

test("suggested items wait for review; rejected ones disappear; nothing becomes a submission receipt", async () => {
  await withRoot(async (root) => {
    const { service, ref } = await synthetic(root);
    let plan = await service.addPlanSuggestion({
      ...ref,
      suggestion: {
        targets: [{ id: "north", name: "north state university" }, { id: "hill", name: "Hill Institute" }],
        goals: ["Visit two campuses"],
        items: [
          { id: "essay", kind: "next-step", title: "Ask a teacher for a recommendation", due: "2026-10-20", dateState: "unverified", target: "north" },
          { id: "hill-app", kind: "deadline", title: "Hill application", due: "2027-01-05", dateState: "unverified", target: "hill" },
        ],
      },
    });
    const suggested = plan.items.filter((item) => item.origin === "suggested");
    assert.deepEqual(suggested.map((item) => [item.id, item.target, item.reviewed]), [["essay-2", "north", false], ["hill-app", "hill", false]], "ids never replace the user's; targets merge by name");
    assert.deepEqual(plan.targets.map((entry) => entry.id), ["north", "lake", "hill"]);
    assert.ok(plan.goals.some((entry) => entry.text === "Visit two campuses"));
    assert.ok(plan.issues.some((issue) => issue.kind === "needs-review" && issue.items.length === 2));
    await assert.rejects(service.setPlanItemStatus({ ...ref, itemId: "hill-app", status: "done" }), /Review the suggested item first/u);
    plan = await service.reviewPlanItem({ ...ref, itemId: "essay-2", accept: true });
    plan = await service.reviewPlanItem({ ...ref, itemId: "hill-app", accept: false });
    assert.equal(plan.items.some((item) => item.id === "hill-app"), false);
    assert.equal(plan.items.find((item) => item.id === "essay-2")!.reviewed, true);
    plan = await service.setPlanItemStatus({ ...ref, itemId: "lake-app", status: "done" });
    assert.equal(plan.items.find((item) => item.id === "lake-app")!.status, "done");
    const preview = await service.preparePlanExport(ref);
    assert.match(unfold(preview.text), /Planning reminder only; Orvlet did not submit anything\./u);
    assert.equal(/submitted|receipt|confirmation number/iu.test(unfold(preview.text).replace(/did not submit/gu, "")), false);
  });
});

test("export happens only when recorded after a save, holds unresolved items and cancels exported ones", async () => {
  await withRoot(async (root) => {
    const { service, ref, planId } = await synthetic(root);
    const fileBefore = await readFile(join(root, "learning", "plans", `${planId}.json`), "utf8");
    const preview = await service.preparePlanExport(ref);
    assert.equal(await readFile(join(root, "learning", "plans", `${planId}.json`), "utf8"), fileBefore, "preparing writes nothing");
    assert.deepEqual(preview.events.map((event) => event.id).sort(), ["essay", "lake-app", "waiver"]);
    assert.deepEqual(preview.held.map((entry) => [entry.id, entry.reason]).sort(), [
      ["aid", "No confirmed date"],
      ["north-ea", "Conflicting deadline"],
      ["north-ea-2", "Conflicting deadline"],
    ]);
    assert.match(preview.text, /^BEGIN:VCALENDAR\r\n/u);
    assert.match(preview.text, new RegExp(`UID:${planId}-essay@orvlet\\.local\\r\\n`, "u"));
    assert.match(preview.text, /DTSTART;VALUE=DATE:20261120\r\nDTEND;VALUE=DATE:20261121/u);
    assert.match(preview.text, /STATUS:TENTATIVE/u, "an unverified date is tentative");
    assert.match(preview.text, /SUMMARY:Lake College: Regular application/u);
    assert.ok(preview.text.split("\r\n").every((line) => new TextEncoder().encode(line).length <= 75), "lines are folded");

    // A cancelled save records nothing (the UI never calls recordPlanExport then).
    let plan = await service.getPlan(ref);
    assert.ok(plan.items.every((item) => item.exportState === "not-exported"));
    plan = await service.recordPlanExport({ ...ref, basedOn: preview.basedOn, itemIds: preview.events.map((event) => event.id) });
    assert.equal(plan.items.find((item) => item.id === "essay")!.exportState, "exported");
    assert.ok(plan.lastExportAt);

    plan = await service.savePlanItem({ ...ref, item: { id: "essay", kind: "requirement", title: "Personal essay final draft", due: "2026-11-25", dateState: "confirmed", target: "north" } });
    assert.equal(plan.items.find((item) => item.id === "essay")!.exportState, "changed-since-export");
    plan = await service.setPlanItemStatus({ ...ref, itemId: "waiver", status: "cancelled" });
    assert.equal(plan.items.find((item) => item.id === "waiver")!.exportState, "cancel-pending");
    await assert.rejects(service.recordPlanExport({ ...ref, basedOn: preview.basedOn, itemIds: ["essay"] }), /changed while the file was being saved/u);

    const second = await service.preparePlanExport(ref);
    assert.match(second.text, /UID:[^\r]+-waiver@orvlet\.local\r\nDTSTAMP:\d{8}T\d{6}Z\r\nSEQUENCE:1\r\n[\s\S]*?STATUS:CANCELLED/u);
    assert.match(second.text, /UID:[^\r]+-essay@orvlet\.local\r\nDTSTAMP:\d{8}T\d{6}Z\r\nSEQUENCE:1\r\nDTSTART;VALUE=DATE:20261125/u);
    assert.ok(second.events.some((event) => event.id === "waiver" && event.cancelled));
    plan = await service.recordPlanExport({ ...ref, basedOn: second.basedOn, itemIds: second.events.map((event) => event.id) });
    assert.equal(plan.items.find((item) => item.id === "waiver")!.exportState, "exported");
    const third = await service.preparePlanExport(ref);
    assert.equal(third.events.some((event) => event.id === "waiver"), false, "a cancellation is sent once");
  });
});

test("a damaged plan file is preserved; text escaping and pure review edge cases", async () => {
  await withRoot(async (root) => {
    const { service, ref, planId } = await synthetic(root);
    const file = join(root, "learning", "plans", `${planId}.json`);
    await writeFile(file, "{oops");
    assert.deepEqual(await service.listPlans({ workspacePath: "/work/applications" }), { plans: [], damaged: 1 });
    await assert.rejects(service.getPlan(ref), /preserved/u);
    assert.equal(await readFile(file, "utf8"), "{oops");
  });
  const plan = {
    version: 1 as const,
    id: "plan-0123456789abcdef",
    owner: { workspaceKey: "/w", workspacePath: "/w" },
    title: "T",
    goals: [],
    targets: [],
    items: [
      { id: "a", kind: "task" as const, title: "Semi; colon, comma\\slash", due: "2026-01-01", dateState: "confirmed" as const, status: "open" as const, origin: "user" as const, reviewed: true, corrections: [], revision: 0, source: { label: "Old page", checkedOn: "2025-01-01" } },
    ],
    exported: {},
    createdAt: 1,
    updatedAt: 1,
  };
  const issues = reviewPlan(plan, TODAY);
  assert.deepEqual(issues.map((issue) => issue.kind).sort(), ["overdue", "stale-source"]);
  assert.match(planCalendarText(plan, plan.items, 0), /SUMMARY:Semi\\; colon\\, comma\\\\slash/u);
});
