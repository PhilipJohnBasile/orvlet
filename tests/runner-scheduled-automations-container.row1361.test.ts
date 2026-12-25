// Run with: ORVLET_TEST_RUNNER_CONTAINER_IMAGE=<image> DOCKER_HOST=unix://$HOME/.colima/default/docker.sock \
//   pnpm exec tsx --test tests/runner-scheduled-automations-container.row1361.test.ts
// Row 1361 (specs/runner-scheduled-automations-row1361.md) against a genuinely separate runner: a Linux
// container with its own sshd, `runner` user and Node.js, reached from this Mac only over SSH on
// 127.0.0.1 with a pinned host key (tests/support/containerRunner.ts). Scheduled runs go through the
// Local Host's runner dispatch (packages/desktop/src/host/cronRunRunner.ts) with a real tasks
// database (AutomationRepo/AutomationService); the runner's own `orvlet exec` runs the agent over
// stdio against a scripted model on this Mac's loopback. Needs the CLI built
// (`node scripts/build-desktop-agent-cli.mjs`).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { startFakeModel, type FakeModel, type ModelStep } from "../apps/orvlet-cli/packages/cli/test/headless-harness.ts";
import { findRunnerEnvironment, runnerEnvironmentPaths, runnerIdentity } from "../packages/shared/src/node/runner-environments/index.ts";
import { AutomationRepo } from "../packages/services/src/session/automationRepo.ts";
import { AutomationService } from "../packages/services/src/session/automationService.ts";
import { createRunnerCronRuns, RUNNER_RUN_CANCELLED, RUNNER_RUN_INTERRUPTED } from "../packages/desktop/src/host/cronRunRunner.ts";
import { RUNNER_HOME, containerRunnerImage, startContainerRunner, type ContainerRunner } from "./support/containerRunner.ts";

const enabled = containerRunnerImage !== undefined;
let runner: ContainerRunner;
let model: FakeModel;
let scratch: string;
let repo: AutomationRepo;
let service: AutomationService;
let identity: string;
const holds = new Map<string, Promise<void>>();
const releases = new Map<string, () => void>();
const TASKS = `${RUNNER_HOME}/runners/app/.orvlet/runner-tasks`;

function hold(name: string) {
  holds.set(name, new Promise<void>((done) => releases.set(name, done)));
}

/** The runner's model: tries a Write first (denied in build mode), then answers. HOLD prompts wait. */
async function responder(body: Record<string, unknown>): Promise<ModelStep> {
  const text = JSON.stringify(body.messages ?? []);
  for (const [name, wait] of holds) if (text.includes(name)) await wait;
  const id = /Orvlet runner task (r-[0-9a-f]{12})/u.exec(text)?.[1];
  const toolResults = (body.messages as Array<{ role: string }> | undefined)?.filter((message) => message.role === "tool").length ?? 0;
  if (toolResults === 0 && id && text.includes("TRY A WRITE")) {
    return { toolCall: { name: "Write", arguments: { file_path: `${TASKS}/${id}/work/blocked.txt`, content: "should never be written\n" } } };
  }
  return { text: "Scheduled check done." };
}

const logger = { info: () => {}, warn: () => {} };
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" } });

async function runnerTaskIds(): Promise<string[]> {
  const listed = await runner.shell(`ls ${TASKS} 2>/dev/null || true`);
  return listed.stdout.split(/\s+/u).filter((entry) => /^r-[0-9a-f]{12}$/u.test(entry)).sort();
}

async function claimRun(automationId: string, workspaceKey: string, at: number): Promise<string> {
  const runId = `${automationId}:${at}`;
  await repo.ensureRunClaimed({ runId, automationId, workspaceKey, scheduledAt: at, trigger: "schedule" });
  return runId;
}

async function waitFor<T>(read: () => Promise<T | false | null | undefined>, label: string, timeoutMs = 120_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await new Promise((done) => setTimeout(done, 500));
  }
}

async function automationFor(prompt: string, target: Partial<{ expectedIdentity: string; maxMinutes: number }> = {}) {
  return await service.create({
    title: prompt.slice(0, 40),
    cronExpr: "0 3 * * *",
    prompt,
    workspacePath: runner.local.workspace,
    recurring: true,
    executionTarget: { kind: "runner", environment: "build", expectedIdentity: target.expectedIdentity ?? identity, mode: "build", maxMinutes: target.maxMinutes ?? 10 },
  });
}

const runsFor = () => createRunnerCronRuns({ repo, runnerHost: { env: runner.local.env }, pollMs: 1_000, logger });

before(async () => {
  if (!enabled) return;
  model = await startFakeModel(responder);
  runner = await startContainerRunner({ image: containerRunnerImage!, runnerModelPort: model.port });
  const added = await runner.addEnvironment("build", "~/runners/app");
  assert.equal(added.code, 0, added.stderr);
  delete runner.local.env.SSH_AUTH_SOCK;
  identity = runnerIdentity(await findRunnerEnvironment(runnerEnvironmentPaths(runner.local.env).file, "build"));
  const workspace = runner.local.workspace;
  git(workspace, "init", "-q", "-b", "main");
  await writeFile(join(workspace, "README.md"), "# Scheduled project\n");
  git(workspace, "add", "README.md");
  git(workspace, "commit", "-q", "-m", "first");
  scratch = await mkdtemp(join(tmpdir(), "orvlet-row1361-"));
  repo = new AutomationRepo(join(scratch, "tasks-index.sqlite"));
  service = new AutomationService(repo);
});
after(async () => {
  if (!enabled) return;
  for (const release of releases.values()) release();
  repo.close();
  await rm(scratch, { recursive: true, force: true });
  await runner.stop();
  await model.close();
});

test("a scheduled run starts one bounded runner task; approvals deny its Write; a duplicate dispatch starts nothing", { skip: !enabled, timeout: 300_000 }, async () => {
  const automation = await automationFor("Scheduled check: TRY A WRITE, then report.");
  assert.equal(automation.executionTarget && automation.executionTarget !== "unreadable" ? automation.executionTarget.expectedIdentity : null, identity);
  const runs = runsFor();
  try {
    const runId = await claimRun(automation.automationId, automation.workspaceKey, 1_700_000_000_000);
    const before = await runnerTaskIds();
    const { taskId } = await runs.dispatch({ runId, automationId: automation.automationId, prompt: automation.prompt, workspacePath: automation.workspacePath, target: automation.executionTarget as never });
    const settled = await waitFor(async () => {
      const run = await repo.getRun(runId);
      return run && run.outcome !== "running" ? run : false;
    }, "the run outcome");
    assert.equal(settled.outcome, "succeeded", settled.error);
    assert.equal(settled.runnerTaskId, taskId);
    assert.equal(settled.runnerIdentity, identity);
    assert.deepEqual(await runnerTaskIds(), [...before, taskId].sort(), "exactly one task on the runner");
    const blocked = await runner.shell(`test -e ${TASKS}/${taskId}/work/blocked.txt && echo present || echo absent`);
    assert.equal(blocked.stdout.trim(), "absent", "the Write that would ask was denied: nobody is present");
    const events = await runner.shell(`cat ${TASKS}/${taskId}/events.jsonl`);
    assert.match(events.stdout, /Write/u, "the agent attempted the Write through its own tool path");
    const message = await runner.shell(`cat ${TASKS}/${taskId}/last-message.txt`);
    assert.match(message.stdout, /Scheduled check done\./u);
    // The same run id dispatched again (a retry or a duplicate message) starts nothing.
    const again = await runs.dispatch({ runId, automationId: automation.automationId, prompt: automation.prompt, workspacePath: automation.workspacePath, target: automation.executionTarget as never });
    assert.equal(again.taskId, taskId);
    assert.deepEqual(await runnerTaskIds(), [...before, taskId].sort(), "no second task");
  } finally {
    runs.dispose();
  }
});

test("a changed environment identity and a stale claim send no command", { skip: !enabled, timeout: 120_000 }, async () => {
  const runs = runsFor();
  try {
    const before = await runnerTaskIds();
    const other = await automationFor("Scheduled check on another host.", { expectedIdentity: "ssh://another-host:22/runners/app" });
    const runId = await claimRun(other.automationId, other.workspaceKey, 1_700_000_100_000);
    await assert.rejects(
      runs.dispatch({ runId, automationId: other.automationId, prompt: other.prompt, workspacePath: other.workspacePath, target: other.executionTarget as never }),
      /now names .* not ssh:\/\/another-host/u,
    );
    const failed = await repo.getRun(runId);
    assert.equal(failed?.outcome, "failed");
    assert.equal(failed?.runnerIdentity, undefined, "nothing was admitted");
    const automation = await automationFor("Scheduled check after a stale claim.");
    const staleRunId = await claimRun(automation.automationId, automation.workspaceKey, 1_700_000_200_000);
    await repo.markRunOutcome(staleRunId, "failed", "settled by the scheduler meanwhile");
    await assert.rejects(
      runs.dispatch({ runId: staleRunId, automationId: automation.automationId, prompt: automation.prompt, workspacePath: automation.workspacePath, target: automation.executionTarget as never }),
      /no longer waiting to start; nothing was sent/u,
    );
    assert.deepEqual(await runnerTaskIds(), before, "no task was started on the runner");
  } finally {
    runs.dispose();
  }
});

test("cancel stops the runner task and records stopped with truthful history", { skip: !enabled, timeout: 300_000 }, async () => {
  hold("HOLD-CANCEL");
  const automation = await automationFor("Scheduled check HOLD-CANCEL.");
  const runs = runsFor();
  try {
    const runId = await claimRun(automation.automationId, automation.workspaceKey, 1_700_000_300_000);
    const { taskId } = await runs.dispatch({ runId, automationId: automation.automationId, prompt: automation.prompt, workspacePath: automation.workspacePath, target: automation.executionTarget as never });
    // The pattern's brackets keep pgrep from matching this check's own shell.
    await waitFor(async () => (await runner.shell(`test -f ${TASKS}/${taskId}/pid && kill -0 $(cat ${TASKS}/${taskId}/pid) && echo running`)).stdout.includes("running"), "the runner task running");
    assert.equal(await service.cancelRun(runId, { workspacePath: automation.workspacePath }), true);
    const settled = await waitFor(async () => {
      const run = await repo.getRun(runId);
      return run && run.outcome !== "running" ? run : false;
    }, "the cancelled outcome");
    assert.deepEqual([settled.outcome, settled.error], ["stopped", RUNNER_RUN_CANCELLED]);
    const marker = await runner.shell(`test -f ${TASKS}/${taskId}/cancelled && echo yes`);
    assert.equal(marker.stdout.trim(), "yes", "the runner recorded the cancel");
    await waitFor(async () => (await runner.shell(`pgrep -f '[r]unner-tasks/${taskId}' >/dev/null && echo alive || echo gone`)).stdout.includes("gone"), "the runner processes ended", 30_000);
    assert.equal(await service.cancelRun(runId, { workspacePath: automation.workspacePath }), false, "a settled run cannot be cancelled again");
  } finally {
    releases.get("HOLD-CANCEL")?.();
    runs.dispose();
  }
});

test("a Host restart follows the recorded runner task to its real outcome and never starts another; an interrupted submission is failed", { skip: !enabled, timeout: 300_000 }, async () => {
  hold("HOLD-RESTART");
  const automation = await automationFor("Scheduled check HOLD-RESTART.");
  const first = runsFor();
  const runId = await claimRun(automation.automationId, automation.workspaceKey, 1_700_000_400_000);
  const { taskId } = await first.dispatch({ runId, automationId: automation.automationId, prompt: automation.prompt, workspacePath: automation.workspacePath, target: automation.executionTarget as never });
  await waitFor(async () => (await runner.shell(`test -f ${TASKS}/${taskId}/pid && echo started`)).stdout.includes("started"), "the runner task started");
  // The Host exits: it stops following without changing the record.
  first.dispose();
  assert.equal((await repo.getRun(runId))?.outcome, "running");
  const before = await runnerTaskIds();
  // The runner finishes while this Mac's Host is down.
  releases.get("HOLD-RESTART")?.();
  await waitFor(async () => (await runner.shell(`test -f ${TASKS}/${taskId}/exit-code && echo done`)).stdout.includes("done"), "the runner task finished");

  // A run whose Host stopped after admitting it but before its task was recorded.
  const interruptedRunId = await claimRun(automation.automationId, automation.workspaceKey, 1_700_000_500_000);
  assert.equal(await repo.admitRunnerRun(interruptedRunId, identity), true);

  const second = runsFor();
  try {
    const reconciled = await second.reconcile();
    assert.ok(reconciled.followed.includes(runId));
    assert.deepEqual(reconciled.interrupted, [interruptedRunId]);
    const settled = await waitFor(async () => {
      const run = await repo.getRun(runId);
      return run && run.outcome !== "running" ? run : false;
    }, "the recovered outcome");
    assert.equal(settled.outcome, "succeeded", settled.error);
    assert.equal(settled.runnerTaskId, taskId);
    const interrupted = await repo.getRun(interruptedRunId);
    assert.deepEqual([interrupted?.outcome, interrupted?.error], ["failed", RUNNER_RUN_INTERRUPTED]);
    assert.deepEqual(await runnerTaskIds(), before, "nothing was started again on the runner");
  } finally {
    second.dispose();
  }
});
