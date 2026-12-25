// Run with: pnpm exec tsx --test tests/cron-project-runs.row1908.test.ts
// One scheduled task in several projects (ledger row 1908; specs/scheduled-tasks.md, "Several projects"):
// the fan-out starts one task per extra project in that project's own workspace, records each project's
// start and end as its own result of the run, lets one project fail alone, and keeps remote identities
// apart from local paths. The task services are recording stand-ins at the real task-service seam; the
// repository is the real AutomationRepo on a temporary tasks-index.sqlite.
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ModelSelection, OrvletAutomationProjectTarget } from "@orvlet/shared";
import { AutomationRepo } from "../packages/services/src/session/automationRepo.ts";
import { AutomationService } from "../packages/services/src/session/automationService.ts";
import { fanOutProjectRuns, projectRunTraceId } from "../packages/desktop/src/host/cronProjectRuns.ts";

type Outcome = { inputId: string; outcome: "succeeded" | "failed" | "stopped"; error?: string };

function recordingService(label: string, failCreate = false) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const listeners = new Map<string, (result: Outcome) => void>();
  let counter = 0;
  const service = {
    calls,
    createTask: async (params: Record<string, unknown>) => {
      calls.push({ method: "createTask", params });
      if (failCreate) throw new Error("The remote host is not connected.");
      counter += 1;
      return { taskId: `${label}-task-${counter}` };
    },
    resumeTask: async () => undefined,
    setAutomationSessionConfig: async () => undefined,
    setConfigOption: async () => undefined,
    sendPrompt: async (params: Record<string, unknown>) => {
      calls.push({ method: "sendPrompt", params });
    },
    onDynamicTaskTerminalOutcome: (taskId: string) => (listener: (result: Outcome) => void) => {
      listeners.set(taskId, listener);
      return { dispose: () => listeners.delete(taskId) };
    },
    setTaskUnread: async (params: Record<string, unknown>) => {
      calls.push({ method: "setTaskUnread", params });
    },
    finish: (taskId: string, result: Outcome) => listeners.get(taskId)?.(result),
    listenerCount: () => listeners.size,
  };
  return service;
}

async function withRepo(run: (repo: AutomationRepo, service: AutomationService, dir: string) => Promise<void>) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-cron-projects-")));
  const repo = new AutomationRepo(join(dir, "tasks-index.sqlite"));
  try {
    await run(repo, new AutomationService(repo, join(dir, "skills")), dir);
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const model: ModelSelection = { providerId: "local", modelId: "fake" } as never;

test("each extra project gets its own task in its own workspace and its own result row", async () => {
  await withRepo(async (repo, service, dir) => {
    const api = join(dir, "api");
    const web = join(dir, "web");
    const created = await service.create({ title: "Nightly", cronExpr: "0 3 * * *", prompt: "Check", workspacePath: dir, recurring: true, extraProjects: [{ workspacePath: api }, { workspacePath: web }] });
    const runId = `${created.automationId}:${Date.now()}`;
    await repo.upsertRunClaimed({ runId, automationId: created.automationId, workspaceKey: created.workspaceKey, scheduledAt: Date.now(), trigger: "schedule" });
    const services = new Map([[api, recordingService("api")], [web, recordingService("web")]]);
    const kept = new Map<string, () => void>();
    await fanOutProjectRuns({
      runId,
      automationId: created.automationId,
      prompt: "Check the build",
      mode: "plan",
      modelSelection: model,
      projects: created.extraProjects!,
      store: repo,
      resolveTaskService: (project: OrvletAutomationProjectTarget) => services.get(project.workspacePath) as never,
      keepSubscription: (key, dispose) => kept.set(key, dispose),
      releaseSubscription: (key) => {
        kept.get(key)?.();
        kept.delete(key);
      },
      logWarn: () => undefined,
    });
    for (const [path, service] of services) {
      const create = service.calls.find((c) => c.method === "createTask");
      assert.equal(create?.params.workspacePath, path, "the task is created in that project's workspace");
      assert.equal(create?.params.automationId, created.automationId);
      assert.equal(create?.params.mode, "plan");
      const send = service.calls.find((c) => c.method === "sendPrompt");
      assert.equal(send?.params.content, "Check the build");
      assert.equal(send?.params.traceId, projectRunTraceId(runId, { workspacePath: path }));
    }
    await settle();
    let [run] = await service.listRuns(created.automationId);
    assert.deepEqual(run?.projects?.map((p) => [p.workspacePath, p.outcome, p.sessionId]).sort(), [
      [api, "running", "api-task-1"],
      [web, "running", "web-task-1"],
    ]);
    // Each project finishes on its own; a stale listener (another run's trace) is ignored.
    services.get(api)!.finish("api-task-1", { inputId: "someone-else", outcome: "failed" });
    services.get(api)!.finish("api-task-1", { inputId: projectRunTraceId(runId, { workspacePath: api }), outcome: "succeeded" });
    services.get(web)!.finish("web-task-1", { inputId: projectRunTraceId(runId, { workspacePath: web }), outcome: "failed", error: "Tests failed" });
    await settle();
    [run] = await service.listRuns(created.automationId);
    const byPath = new Map(run!.projects!.map((p) => [p.workspacePath, p]));
    assert.equal(byPath.get(api)?.outcome, "succeeded");
    assert.equal(byPath.get(web)?.outcome, "failed");
    assert.equal(byPath.get(web)?.error, "Tests failed");
    assert.ok(services.get(api)!.calls.some((c) => c.method === "setTaskUnread" && c.params.taskId === "api-task-1" && c.params.unread === true));
    assert.equal(services.get(api)!.listenerCount(), 0, "the subscription is released when the task ends");
  });
});

test("a project that cannot start fails alone; the others still run, and remote identities stay apart", async () => {
  await withRepo(async (repo, service, dir) => {
    const created = await service.create({ title: "Mixed", cronExpr: "0 3 * * *", prompt: "Check", workspacePath: dir, recurring: true });
    const runId = `${created.automationId}:${Date.now()}`;
    await repo.upsertRunClaimed({ runId, automationId: created.automationId, workspaceKey: created.workspaceKey, scheduledAt: Date.now(), trigger: "schedule" });
    const remote = { workspacePath: "/srv/app", workspaceIdentity: "ssh:alpha:/srv/app" };
    const local = { workspacePath: "/srv/app" };
    const services = new Map([
      [remote.workspaceIdentity, recordingService("remote", true)],
      [local.workspacePath, recordingService("local")],
    ]);
    await fanOutProjectRuns({
      runId,
      automationId: created.automationId,
      prompt: "Check",
      modelSelection: model,
      projects: [remote, local],
      store: repo,
      resolveTaskService: (project: OrvletAutomationProjectTarget) => services.get(project.workspaceIdentity ?? project.workspacePath) as never,
      keepSubscription: () => undefined,
      releaseSubscription: () => undefined,
      logWarn: () => undefined,
    });
    await settle();
    const [run] = await service.listRuns(created.automationId);
    const projects = new Map(run!.projects!.map((p) => [p.projectKey, p]));
    assert.equal(projects.get("ssh:alpha:/srv/app")?.outcome, "failed_to_dispatch");
    assert.equal(projects.get("ssh:alpha:/srv/app")?.error, "The remote host is not connected.");
    assert.equal(projects.get("/srv/app")?.outcome, "running", "the local project with the same path still ran");
    assert.equal(projects.get("/srv/app")?.sessionId, "local-task-1");
  });
});

test("a project whose task service cannot be found fails with that reason", async () => {
  await withRepo(async (repo, service, dir) => {
    const created = await service.create({ title: "Gone", cronExpr: "0 3 * * *", prompt: "Check", workspacePath: dir, recurring: true });
    const runId = `${created.automationId}:${Date.now()}`;
    await repo.upsertRunClaimed({ runId, automationId: created.automationId, workspaceKey: created.workspaceKey, scheduledAt: Date.now(), trigger: "schedule" });
    await fanOutProjectRuns({
      runId,
      automationId: created.automationId,
      prompt: "Check",
      modelSelection: model,
      projects: [{ workspacePath: "/nowhere" }],
      store: repo,
      resolveTaskService: () => {
        throw new Error("Orvlet task service is not initialized.");
      },
      keepSubscription: () => undefined,
      releaseSubscription: () => undefined,
      logWarn: () => undefined,
    });
    const [run] = await service.listRuns(created.automationId);
    assert.equal(run?.projects?.[0]?.outcome, "failed_to_dispatch");
    assert.match(run?.projects?.[0]?.error ?? "", /not initialized/u);
  });
});
