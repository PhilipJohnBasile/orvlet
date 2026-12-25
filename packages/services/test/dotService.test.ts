// Run with: pnpm exec tsx --test packages/services/test/dotService.test.ts
// specs/dots.md: the Local Host dot service against a real AutomationService over a temporary
// tasks database: setup, feedback, research on/off/interval, pause and resume, Run now, stop,
// and that an unreadable settings file is never overwritten.
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseDotSettingsText } from "@orvlet/shared/dots";
import { AutomationRepo } from "../src/session/automationRepo.js";
import { AutomationService } from "../src/session/automationService.js";
import { toAutomationCreateParams } from "../src/orvlet-agent/automationCreateParams.js";
import { createDotService, type DotAutomationPort } from "../src/dots/dotService.js";

async function withDot(
  run: (ctx: {
    dot: ReturnType<typeof createDotService>;
    service: AutomationService;
    automations: DotAutomationPort;
    settingsPath: string;
    workspace: string;
    stopped: string[];
    manualRuns: string[];
  }) => Promise<void>,
) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-dot-service-")));
  const repo = new AutomationRepo(join(dir, "tasks-index.sqlite"));
  const service = new AutomationService(repo);
  const workspace = join(dir, "dot", "research");
  const stopped: string[] = [];
  const manualRuns: string[] = [];
  const scope = (params: { workspacePath: string; workspaceIdentity?: string }) => ({
    workspacePath: params.workspacePath,
    workspaceIdentity: params.workspaceIdentity,
  });
  // The same mapping the agent service uses (orvletAgentService createAutomation and friends).
  const automations: DotAutomationPort = {
    // The same mapping as the agent service's Host-internal port (createProfiledAutomation).
    createProfiledAutomation: (params) => service.create({ ...toAutomationCreateParams(params), agentProfile: params.agentProfile }),
    updateAutomation: (params) =>
      service.update(
        params.automationId,
        { title: params.title, prompt: params.prompt, scheduleRule: params.scheduleRule },
        scope(params),
      ),
    setAutomationEnabled: (params) => service.setEnabled(params.automationId, params.enabled, scope(params)),
    listAutomations: (params) => service.list(scope(params)),
    listAutomationRuns: (params) => service.listRuns(params.automationId, scope(params)),
    runAutomationNow: async (params) => {
      const claimed = await service.runNow(params.automationId, scope(params));
      if (!claimed) return { status: "duplicate" };
      manualRuns.push(claimed.run.runId);
      return { status: "queued" };
    },
  };
  const settingsPath = join(dir, "home", ".orvlet", "cli", "dot.json");
  const dot = createDotService({
    automations,
    tasks: { stopGeneration: async (params) => void stopped.push(params.taskId) },
    settingsPath,
    researchWorkspacePath: workspace,
  });
  try {
    await run({ dot, service, automations, settingsPath, workspace, stopped, manualRuns });
  } finally {
    dot.dispose();
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("nothing exists until the user sets the dot up; setup writes a valid file with research off", async () => {
  await withDot(async ({ dot, service, settingsPath }) => {
    const empty = await dot.getDot();
    assert.equal(empty.settings, null);
    await assert.rejects(dot.setResearch({ enabled: true, intervalHours: 6, allowWeb: false }), /Set up your bot first/);
    await assert.rejects(dot.addFeedback({ text: "x" }), /Set up your bot first/);
    const saved = await dot.saveProfile({ enabled: true, name: "Juniper", about: "Brief.", goals: ["Ship 2.0", "Tidy docs"] });
    assert.equal(saved.settings?.name, "Juniper");
    assert.deepEqual(saved.settings?.goals.map((goal) => goal.text), ["Ship 2.0", "Tidy docs"]);
    assert.equal(saved.settings?.research.enabled, false);
    const parsed = parseDotSettingsText(await readFile(settingsPath, "utf8"));
    assert.equal(parsed.ok && parsed.settings?.enabled, true);
    assert.equal((await service.list()).length, 0, "no automation while research is off");
  });
});

test("research on creates one read-only research automation; interval, off, pause and resume update it", async () => {
  await withDot(async ({ dot, service, workspace }) => {
    await dot.saveProfile({ enabled: true, name: "Juniper", about: "", goals: ["Ship 2.0"] });
    const on = await dot.setResearch({ enabled: true, intervalHours: 6, allowWeb: false });
    const id = on.settings?.research.automationId;
    assert.ok(id);
    assert.equal(on.research.scheduled, true);
    let [automation] = await service.list();
    assert.equal(automation?.automationId, id);
    assert.equal(automation?.agentProfile, "dot-research");
    assert.equal(automation?.workspacePath, workspace);
    assert.equal(automation?.mode, "build");
    assert.equal(automation?.catchUpPolicy, "skip");
    assert.equal(automation?.title, "Juniper: proactive research");
    assert.equal(automation?.scheduleRule?.unit, "hourly");
    assert.equal(automation?.scheduleRule?.interval, 6);
    assert.match(automation?.prompt ?? "", /Do not use the web/);

    await dot.setResearch({ enabled: true, intervalHours: 12, allowWeb: true });
    [automation] = await service.list();
    assert.equal(automation?.scheduleRule?.interval, 12);
    assert.match(automation?.prompt ?? "", /You may search and read the web/);
    assert.equal((await service.list()).length, 1, "the same automation is updated, not duplicated");

    const paused = await dot.setPaused({ paused: true });
    assert.equal(paused.research.scheduled, false);
    await assert.rejects(dot.runResearchNow(), /Your bot is paused\./);
    const resumed = await dot.setPaused({ paused: false });
    assert.equal(resumed.research.scheduled, true);

    const off = await dot.saveProfile({ enabled: false, name: "Juniper", about: "", goals: ["Ship 2.0"] });
    assert.equal(off.research.scheduled, false);
    await assert.rejects(dot.runResearchNow(), /turned off/);
    await dot.saveProfile({ enabled: true, name: "Juniper", about: "", goals: ["Ship 2.0"] });
    const researchOff = await dot.setResearch({ enabled: false, intervalHours: 12, allowWeb: true });
    assert.equal(researchOff.research.scheduled, false);
    assert.equal(researchOff.settings?.research.automationId, id, "the automation and its history stay");
    await assert.rejects(dot.runResearchNow(), /Proactive research is turned off\./);
  });
});

test("Run now claims a manual research run that appears in Activity; Stop only stops research tasks", async () => {
  await withDot(async ({ dot, manualRuns, stopped }) => {
    await dot.saveProfile({ enabled: true, name: "Juniper", about: "", goals: [] });
    await dot.setResearch({ enabled: true, intervalHours: 24, allowWeb: false });
    assert.deepEqual(await dot.runResearchNow(), { status: "queued" });
    assert.deepEqual(await dot.runResearchNow(), { status: "duplicate" });
    const activity = await dot.listActivity();
    assert.equal(activity.length, 1);
    assert.equal(activity[0]?.runId, manualRuns[0]);
    assert.equal(activity[0]?.trigger, "manual");
    await assert.rejects(dot.stopRun({ taskId: "someone-elses-task" }), /not one of your bot's research runs/);
    assert.deepEqual(stopped, []);
  });
});

test("feedback becomes a preference; remove deletes it", async () => {
  await withDot(async ({ dot }) => {
    await dot.saveProfile({ enabled: true, name: "Juniper", about: "", goals: [] });
    const first = await dot.addFeedback({ text: "Cite file paths with line numbers" });
    const [preference] = first.settings?.preferences ?? [];
    assert.equal(preference?.text, "Cite file paths with line numbers");
    await assert.rejects(dot.addFeedback({ text: "   " }));
    const removed = await dot.removePreference({ id: preference!.id });
    assert.deepEqual(removed.settings?.preferences, []);
  });
});

test("an unreadable file is reported and never overwritten", async () => {
  await withDot(async ({ dot, settingsPath }) => {
    await dot.saveProfile({ enabled: true, name: "Juniper", about: "", goals: [] });
    await writeFile(settingsPath, "{ broken");
    const view = await dot.getDot();
    assert.match(view.error ?? "", /not valid JSON/);
    await assert.rejects(dot.addFeedback({ text: "x" }), /Fix or remove/);
    assert.equal(await readFile(settingsPath, "utf8"), "{ broken");
  });
});

test("creation is idempotent: an existing research automation is adopted, extras are turned off", async () => {
  await withDot(async ({ dot, service, automations, settingsPath, workspace }) => {
    await dot.saveProfile({ enabled: true, name: "Juniper", about: "", goals: [] });
    const first = await dot.setResearch({ enabled: true, intervalHours: 24, allowWeb: false });
    const id = first.settings?.research.automationId;
    // Simulate a settings write that failed after the automation was created: the id is lost.
    const text = JSON.parse(await readFile(settingsPath, "utf8"));
    delete text.research.automationId;
    await writeFile(settingsPath, JSON.stringify(text));
    // And a second research automation left over from an earlier failure.
    const extra = await automations.createProfiledAutomation({ workspacePath: workspace, title: "left over", cronExpr: "0 * * * *", prompt: "x", agentProfile: "dot-research" });
    const again = await dot.setResearch({ enabled: true, intervalHours: 24, allowWeb: false });
    assert.equal(again.settings?.research.automationId, id, "the oldest research automation is adopted");
    const all = await service.list();
    assert.equal(all.filter((automation) => automation.agentProfile === "dot-research").length, 2, "nothing new was created");
    assert.equal(all.find((automation) => automation.automationId === extra.automationId)?.enabled, false);
  });
});

test("a recorded id that is not a research automation is never rewritten", async () => {
  await withDot(async ({ dot, service, settingsPath, workspace }) => {
    await dot.saveProfile({ enabled: true, name: "Juniper", about: "", goals: [] });
    const foreign = await service.create({ title: "My nightly report", cronExpr: "0 3 * * *", prompt: "report", workspacePath: workspace, recurring: true });
    const text = JSON.parse(await readFile(settingsPath, "utf8"));
    text.research = { enabled: false, intervalHours: 24, allowWeb: false, automationId: foreign.automationId };
    await writeFile(settingsPath, JSON.stringify(text));
    const view = await dot.getDot();
    assert.equal(view.research.missing, true);
    const on = await dot.setResearch({ enabled: true, intervalHours: 6, allowWeb: false });
    assert.notEqual(on.settings?.research.automationId, foreign.automationId);
    const untouched = await service.get(foreign.automationId);
    assert.equal(untouched?.title, "My nightly report");
    assert.equal(untouched?.prompt, "report");
    assert.equal(untouched?.agentProfile, undefined);
    assert.equal(untouched?.enabled, true);
  });
});
