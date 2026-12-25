// Actual scheduler entrypoint in a VM with production SQLite; no utility process or model launch.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import * as shared from "@orvlet/shared";
import * as schedulerServices from "@orvlet/services/automation-scheduler";
import { AutomationRepo } from "@orvlet/services/session/automationRepo";
import * as recovery from "../src/scheduler/contextOperationRecovery.js";
import * as webhook from "../src/scheduler/automationWebhookSecretBridge.js";
import * as upcoming from "../src/scheduler/nextRun.js";
import * as idle from "../src/scheduler/idleTaskScheduling.js";
import * as manual from "../src/scheduler/manualClaimRelease.js";

async function until(check: () => Promise<boolean>) {
  for (let i = 0; i < 200; i++) { if (await check()) return; await new Promise((r) => setTimeout(r, 5)); }
  assert.fail("scheduler transition did not complete");
}
for (const policy of ["skip", "ask", "manual"] as const) test(`scheduler restart recovers accepted ${policy} before missed-run handling and settles once`, async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-scheduler-accepted-"));
  const path = join(dir, "index.sqlite"); let repo = new AutomationRepo(path);
  const first = Date.parse("2026-11-06T12:00:00Z"); const now = first + 700000;
  const posted: any[] = []; let receive: ((event: { data: unknown }) => void) | undefined;
  try {
    const a = await repo.create({ title: "Recovery", prompt: "original", cronExpr: "* * * * *", recurring: true,
      workspacePath: dir, contextMode: "one-continuing-task", catchUpPolicy: policy === "manual" ? "skip" : policy }, { nextRunAt: policy === "manual" ? first + 3600000 : first });
    let runId = `${a.automationId}:${first}`;
    if (policy === "manual") { const claim = await repo.runNow(a.automationId, { now: first }); assert.ok(claim); runId = claim.run.runId; }
    else { await repo.claimDue(first); await repo.upsertRunClaimed({ runId, automationId: a.automationId, workspaceKey: a.workspaceKey, scheduledAt: first, trigger: "schedule" }); }
    const saved = await repo.reserveContextOperation({ automationId: a.automationId, operationId: runId, revision: a.contextRevision!, workspaceKey: a.workspaceKey, prompt: "original", modelSelection: { providerId: "fixture", modelId: "model" } });
    await repo.authorizeContextOperation(runId); await repo.settleContextOperation(runId, "accepted");
    repo.close(); repo = new AutomationRepo(path);
    const source = await readFile(new URL("../src/scheduler/index.ts", import.meta.url), "utf8");
    const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    runInNewContext(compiled, { exports: {}, Date: class extends Date { static override now() { return now; } }, setInterval: () => 1, clearInterval() {},
      process: { parentPort: { on: (_: string, listener: typeof receive) => { receive = listener; }, postMessage: (message: unknown) => posted.push(message) }, exit: () => assert.fail("unexpected scheduler exit") },
      require: (name: string) => {
        if (name.startsWith("@orvlet/shared")) return shared;
        if (name === "@orvlet/services/automation-scheduler") return { ...schedulerServices, AutomationRepo: class { constructor() { return repo; } },
          createAutomationEventMonitor: () => ({ sync: async () => {}, dispose() {} }), createGitHubService: () => ({}), createCliCommentSource: () => ({}),
          createPullRequestWatchStore: () => ({ read: async () => ({ settings: { pollIntervalSeconds: 60 } }) }) };
        const modules: Record<string, unknown> = { "./contextOperationRecovery.js": recovery, "./automationWebhookSecretBridge.js": webhook, "./nextRun.js": upcoming, "./idleTaskScheduling.js": idle, "./manualClaimRelease.js": manual };
        if (name in modules) return modules[name]; throw new Error(`Unexpected dependency: ${name}`);
      },
    });
    await until(async () => posted.some((message) => message.type === "cron-dispatch-request"));
    const requests = posted.filter((message) => message.type === "cron-dispatch-request");
    assert.equal(requests.length, 1); assert.equal(requests[0].runId, runId); assert.equal(requests[0].prompt, "original");
    assert.equal((await repo.getRun(runId))?.dispatchStatus, "claimed", "accepted work cannot be skipped before its recovered result");
    const result = { type: "cron-dispatch-result", runId, ok: true, sessionId: saved.operation.reservation.taskId };
    receive!({ data: result });
    await until(async () => (await repo.get(a.automationId))?.runCount === 1);
    receive!({ data: result }); await new Promise((r) => setTimeout(r, 25));
    assert.equal((await repo.get(a.automationId))?.runCount, 1);
    assert.equal((await repo.getRun(runId))?.dispatchStatus, "dispatched");
    assert.equal(await repo.pendingContextOperation(a.automationId), null);
    assert.equal(posted.filter((message) => message.type === "cron-dispatch-request").length, 1);
  } finally { repo.close(); await rm(dir, { recursive: true, force: true }); }
});
