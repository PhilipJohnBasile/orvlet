// Run with: pnpm exec tsx --test packages/services/test/dotEditions.test.ts
// specs/dots.md, "Daily editions" and "Follow-ups in a research chat": the Local Host dot service
// against a real AutomationService over a temporary tasks database. Editions are read from the
// research runs' own tasks; a follow-up is a one-shot dot-research automation bound to a research
// run's task, refused for any other task, never adopted as the research schedule, cancellable, and
// cancelled when research stops.
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { dotCardFeedbackText, DOT_FOLLOW_UP_PREFIX, type DotTaskTurn } from "@orvlet/shared";
import { AutomationRepo } from "../src/session/automationRepo.js";
import { AutomationService } from "../src/session/automationService.js";
import { toAutomationCreateParams } from "../src/orvlet-agent/automationCreateParams.js";
import { createDotService, type DotAutomationPort } from "../src/dots/dotService.js";
import { dotTaskTurns, readResearchTaskTurns } from "../src/dots/dotEditions.js";

const REPORT = [
  "Intro line that is not a card.",
  "## Release checklist is stale",
  "The checklist in README.md still lists the old tag step.",
  "## Next step: update the notes",
  "Start a task to draft the release notes.",
  "## Question",
  "Should the tag be signed?",
].join("\n");

async function withDot(
  run: (ctx: {
    dot: ReturnType<typeof createDotService>;
    service: AutomationService;
    repo: AutomationRepo;
    turns: Map<string, DotTaskTurn[]>;
    researchRun: (taskId: string) => Promise<string>;
  }) => Promise<void>,
) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-dot-editions-")));
  const repo = new AutomationRepo(join(dir, "tasks-index.sqlite"));
  const service = new AutomationService(repo);
  const workspace = join(dir, "dot", "research");
  const scope = (params: { workspacePath: string; workspaceIdentity?: string }) => ({
    workspacePath: params.workspacePath,
    workspaceIdentity: params.workspaceIdentity,
  });
  const automations: DotAutomationPort = {
    // The same mapping as the agent service's Host-internal port (createProfiledAutomation).
    createProfiledAutomation: (params) =>
      service.create({
        ...toAutomationCreateParams(params),
        agentProfile: params.agentProfile,
        ...(params.targetTaskId ? { targetTaskId: params.targetTaskId } : {}),
      }),
    updateAutomation: (params) =>
      service.update(params.automationId, { title: params.title, prompt: params.prompt, scheduleRule: params.scheduleRule }, scope(params)),
    setAutomationEnabled: (params) => service.setEnabled(params.automationId, params.enabled, scope(params)),
    listAutomations: (params) => service.list(scope(params)),
    listAutomationRuns: (params) => service.listRuns(params.automationId, scope(params)),
    runAutomationNow: async () => ({ status: "queued" }),
  };
  const turns = new Map<string, DotTaskTurn[]>();
  const dot = createDotService({
    automations,
    tasks: { stopGeneration: async () => undefined },
    readTurns: async (taskId) => {
      const found = turns.get(taskId);
      if (!found) throw new Error(`no task ${taskId}`);
      return found;
    },
    settingsPath: join(dir, "home", ".orvlet", "cli", "dot.json"),
    researchWorkspacePath: workspace,
  });
  /** A finished research run of the research automation whose task is `taskId`. */
  const researchRun = async (taskId: string) => {
    const automationId = (await dot.getDot()).settings!.research.automationId!;
    const claimed = await repo.runNow(automationId, { now: Date.now() });
    assert.ok(claimed);
    await repo.markManualRunDispatched({ runId: claimed.run.runId, sessionId: taskId, dispatchedAt: Date.now() });
    await repo.markRunOutcome(claimed.run.runId, "succeeded");
    await repo.releaseManualClaim(automationId, claimed.run.workspaceKey, claimed.run.runId);
    return claimed.run.runId;
  };
  try {
    await dot.saveProfile({ enabled: true, name: "Juniper", about: "", goals: ["Ship 2.0"] });
    await dot.setResearch({ enabled: true, intervalHours: 24, allowWeb: false, allowPersonalData: true });
    await run({ dot, service, repo, turns, researchRun });
  } finally {
    dot.dispose();
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("the research prompt asks for an edition of at most five cards", async () => {
  await withDot(async ({ service }) => {
    const [automation] = await service.list();
    assert.match(automation!.prompt, /at most 5 cards/u);
    assert.match(automation!.prompt, /## /u);
  });
});

test("a finished research run is an edition of bounded cards; feedback on a card is a preference the next run uses", async () => {
  await withDot(async ({ dot, turns, researchRun }) => {
    turns.set("task-1", [{ prompt: "Proactive research for Juniper.", report: REPORT }]);
    const runId = await researchRun("task-1");
    const [edition] = await dot.listEditions();
    assert.equal(edition?.runId, runId);
    assert.equal(edition?.taskId, "task-1");
    assert.deepEqual(edition?.cards.map((card) => card.title), ["Release checklist is stale", "Next step: update the notes", "Question"]);
    assert.match(edition!.cards[0]!.body, /old tag step/u);

    const more = dotCardFeedbackText("more", "Release checklist is stale");
    const view = await dot.addFeedback({ text: more });
    const preference = view.settings!.preferences.find((entry) => entry.text === more);
    assert.ok(preference, "the curation is kept as a preference");
    const removed = await dot.removePreference({ id: preference.id });
    assert.equal(removed.settings!.preferences.some((entry) => entry.text === more), false, "Remove feedback takes it back");
  });
});

test("an unreadable research task leaves out only its edition", async () => {
  await withDot(async ({ dot, turns, researchRun }) => {
    turns.set("task-ok", [{ prompt: "Proactive research for Juniper.", report: "## One\nBody" }]);
    await researchRun("task-ok");
    await researchRun("task-missing");
    const editions = await dot.listEditions();
    assert.deepEqual(editions.map((edition) => edition.taskId), ["task-ok"]);
  });
});

test("a follow-up is a one-shot read-only automation bound to a research run's own task", async () => {
  await withDot(async ({ dot, service, turns, researchRun }) => {
    turns.set("task-1", [{ prompt: "Proactive research for Juniper.", report: REPORT }]);
    await researchRun("task-1");
    await assert.rejects(dot.scheduleFollowUp({ taskId: "some-other-task", delayMinutes: 60 }), /not one of your bot's research runs/u);
    const before = Date.now();
    const followUp = await dot.scheduleFollowUp({ taskId: "task-1", delayMinutes: 60, note: "the tag step" });
    assert.equal(followUp.status, "scheduled");
    const stored = (await service.list()).find((automation) => automation.automationId === followUp.automationId)!;
    assert.equal(stored.agentProfile, "dot-research");
    assert.equal(stored.targetTaskId, "task-1");
    assert.equal(stored.recurring, false);
    assert.equal(stored.mode, "build");
    assert.ok(stored.prompt.startsWith(`${DOT_FOLLOW_UP_PREFIX}Juniper.`));
    assert.match(stored.prompt, /read-only tools only/u);
    assert.match(stored.prompt, /the tag step/u);
    assert.ok(stored.nextRunAt! >= before + 59 * 60_000 && stored.nextRunAt! <= Date.now() + 61 * 60_000);
    await assert.rejects(dot.scheduleFollowUp({ taskId: "task-1", delayMinutes: 10 }), /already scheduled/u);

    // The follow-up is never taken for the research schedule, also after the settings change.
    const view = await dot.setResearch({ enabled: true, intervalHours: 12, allowWeb: false, allowPersonalData: true });
    assert.notEqual(view.settings!.research.automationId, followUp.automationId);
    assert.equal((await service.list()).find((automation) => automation.automationId === followUp.automationId)?.enabled, true);

    await dot.cancelFollowUp({ automationId: followUp.automationId });
    const [cancelled] = await dot.listFollowUps();
    assert.equal(cancelled?.status, "cancelled");
    await assert.rejects(dot.cancelFollowUp({ automationId: followUp.automationId }), /has not run yet/u);
  });
});

test("a follow-up that ran shows its own answer; stopping research cancels a waiting follow-up", async () => {
  await withDot(async ({ dot, repo, turns, researchRun }) => {
    turns.set("task-1", [{ prompt: "Proactive research for Juniper.", report: REPORT }]);
    await researchRun("task-1");
    const first = await dot.scheduleFollowUp({ taskId: "task-1", delayMinutes: 10 });
    const claimed = await repo.runNow(first.automationId, { now: Date.now() });
    assert.ok(claimed);
    await repo.markManualRunDispatched({ runId: claimed.run.runId, sessionId: "task-1", dispatchedAt: Date.now() });
    await repo.markRunOutcome(claimed.run.runId, "succeeded");
    turns.set("task-1", [
      { prompt: "Proactive research for Juniper.", report: REPORT },
      { prompt: "Thanks, a note of mine", report: "ok" },
      { prompt: `${DOT_FOLLOW_UP_PREFIX}Juniper.\nCheck again`, report: "FOLLOW_UP_UPDATE: the tag step is fixed." },
    ]);
    const [done] = await dot.listFollowUps();
    assert.equal(done?.status, "done");
    assert.equal(done?.result, "FOLLOW_UP_UPDATE: the tag step is fixed.");
    const [edition] = await dot.listEditions();
    assert.equal(edition?.cards[0]?.title, "Release checklist is stale", "the edition stays the first turn's report");

    const waiting = await dot.scheduleFollowUp({ taskId: "task-1", delayMinutes: 60 });
    await dot.setResearch({ enabled: false, intervalHours: 24, allowWeb: false, allowPersonalData: true });
    const rows = await dot.listFollowUps();
    assert.equal(rows.find((row) => row.automationId === waiting.automationId)?.status, "cancelled");
    assert.equal(rows.find((row) => row.automationId === first.automationId)?.status, "done");
    await assert.rejects(dot.scheduleFollowUp({ taskId: "task-1", delayMinutes: 60 }), /Turn on proactive research/u);
  });
});

test("task turns: user prompts with the last assistant text after each", () => {
  const message = (role: "user" | "assistant", text: string, synthetic = false) =>
    ({ info: { role }, parts: [{ type: "text", text, ...(synthetic ? { synthetic: true } : {}) }] }) as never;
  assert.deepEqual(
    dotTaskTurns([
      message("user", "Proactive research for Juniper."),
      message("assistant", "thinking out loud"),
      message("assistant", "## Card\nBody"),
      message("user", "reminder", true),
      message("user", `${DOT_FOLLOW_UP_PREFIX}Juniper.`),
      message("assistant", "update"),
    ]),
    [
      { prompt: "Proactive research for Juniper.", report: "## Card\nBody" },
      { prompt: `${DOT_FOLLOW_UP_PREFIX}Juniper.`, report: "update" },
    ],
  );
});

test("a research task that is not loaded after a relaunch is resumed once, then read", async () => {
  const resumed: string[] = [];
  let loaded = false;
  const message = (role: "user" | "assistant", text: string) => ({ info: { role }, parts: [{ type: "text", text }] }) as never;
  const ports = {
    readMessages: async (taskId: string) => {
      if (!loaded) throw new Error(`Session is not active: ${taskId}`);
      return [message("user", "Proactive research for Juniper."), message("assistant", "## A\nB")];
    },
    resumeTask: async (taskId: string) => {
      resumed.push(taskId);
      loaded = true;
    },
  };
  assert.deepEqual(await readResearchTaskTurns("task-1", ports), [{ prompt: "Proactive research for Juniper.", report: "## A\nB" }]);
  assert.deepEqual(resumed, ["task-1"]);
  // Any other read failure is not answered by resuming.
  await assert.rejects(
    readResearchTaskTurns("task-2", { readMessages: async () => { throw new Error("transport closed"); }, resumeTask: ports.resumeTask }),
    /transport closed/u,
  );
  assert.deepEqual(resumed, ["task-1"]);
});
