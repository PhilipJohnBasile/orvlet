/* oxlint-disable eslint(max-lines) -- One real-app scenario: every phase depends on the repositories and pipeline records the previous phases left in the same disposable home. */
// Row 1324 real-app acceptance (specs/multi-repository-migration-pipeline-v153-row-1324.md): the
// source desktop app on a disposable home runs the Multi-repository migration dialog across two
// disposable Git repositories that depend on each other, with a real local model served by
// llama.cpp's llama-server on its own loopback port. app-web (the current project) imports
// formatPrice from lib-core by a relative path, so the migration must change lib-core first and then
// app-web. Every edit goes through the ordinary "Ask before changes" approval in each task's own
// view; the fixture answers Allow once as the user.
//
// Phases:
//   1. Plan: the dialog refuses a dependency cycle, then shows lib-core before app-web.
//   2. Run: the production task-service adapter creates one task per repository in order; the
//      app-web prompt carries lib-core's summary as escaped reference data; both repositories end
//      migrated, their own checks pass, and neither has a new commit.
//   3. Restart-recover: a second pipeline is quit while its first task waits for approval; after a
//      relaunch the persisted pipeline is listed, Resume re-reads the recorded task instead of
//      creating a replacement, and the outcome shown is the task's truthful state.
//   4. Stop: a third pipeline is stopped while its first task waits for approval; the stage is
//      stopped, the downstream repository never gets a task and its files are untouched.
//
// Run: ORVLET_FIXTURE_OUTPUT=<dir> ORVLET_TEST_MIGRATION_GGUF=<file.gguf> \
//      ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT=1 pnpm exec tsx tests/fixtures/multi-repo-migration-real-app.mjs
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { approveOnceIfAsked, launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

const output = process.env.ORVLET_FIXTURE_OUTPUT;
assert.ok(output, "ORVLET_FIXTURE_OUTPUT is required");
await mkdir(output, { recursive: true });
const GGUF = process.env.ORVLET_TEST_MIGRATION_GGUF;
const SERVER = process.env.ORVLET_TEST_LLAMA_SERVER ?? "/opt/homebrew/bin/llama-server";
const CONTEXT = Number(process.env.ORVLET_TEST_MIGRATION_CONTEXT ?? 32768);
const STAGE_TIMEOUT_MS = Number(process.env.ORVLET_TEST_MIGRATION_STAGE_TIMEOUT_MS ?? 600_000);
if (!GGUF || !existsSync(GGUF)) throw new Error("Set ORVLET_TEST_MIGRATION_GGUF to a local .gguf file.");
const port = await new Promise((resolve) => {
  const server = createServer();
  server.listen(0, "127.0.0.1", () => {
    const { port: free } = server.address();
    server.close(() => resolve(free));
  });
});

const GIT_ENV = {
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.com",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.com",
};
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV }).trim();
const nodeCheck = (cwd) => {
  try {
    return { ok: true, output: execFileSync(process.execPath, ["check.mjs"], { cwd, encoding: "utf8", env: { PATH: process.env.PATH } }).trim() };
  } catch (error) {
    return { ok: false, output: `${error.stdout ?? ""}${error.stderr ?? ""}`.trim().slice(0, 1_000) };
  }
};

// The two disposable repositories. app-web imports lib-core through a relative sibling path, so it
// genuinely depends on lib-core's exported name.
const LIB_PRICE = [
  "// Price formatting shared by the storefronts.",
  "export function formatPrice(cents) {",
  "  return `$${(cents / 100).toFixed(2)}`;",
  "}",
  "",
].join("\n");
const LIB_CHECK = [
  'import * as price from "./src/price.js";',
  'if (typeof price.formatAmount !== "function") throw new Error("lib-core must export formatAmount");',
  'if ("formatPrice" in price) throw new Error("lib-core must no longer export formatPrice");',
  'if (price.formatAmount(1234) !== "$12.34") throw new Error("formatAmount(1234) must stay $12.34");',
  'console.log("lib-core check passed");',
  "",
].join("\n");
const APP_CART = [
  'import { formatPrice } from "../../lib-core/src/price.js";',
  "",
  "// Cart total in the storefront's display format.",
  "export function cartTotal(items) {",
  "  const cents = items.reduce((sum, item) => sum + item.cents * item.quantity, 0);",
  "  return formatPrice(cents);",
  "}",
  "",
].join("\n");
const APP_CHECK = [
  'import { readFile } from "node:fs/promises";',
  'import { cartTotal } from "./src/cart.js";',
  'const source = await readFile(new URL("./src/cart.js", import.meta.url), "utf8");',
  'if (/formatPrice/u.test(source)) throw new Error("app-web still uses formatPrice");',
  'if (!/formatAmount/u.test(source)) throw new Error("app-web must use formatAmount");',
  'if (cartTotal([{ cents: 250, quantity: 2 }, { cents: 99, quantity: 1 }]) !== "$5.99") throw new Error("cartTotal changed behaviour");',
  'console.log("app-web check passed");',
  "",
].join("\n");
const GOAL =
  "Rename the exported function formatPrice to formatAmount everywhere. In lib-core, rename the function in src/price.js and keep its behaviour; do not keep a formatPrice alias. " +
  "In app-web, src/cart.js imports it from ../../lib-core/src/price.js: update that import and the call to formatAmount. Edit only the files that need it, then run `node check.mjs` in the repository to verify.";
const RESTART_GOAL = "Add a one-line comment `// Reviewed for the 2026 migration.` at the top of src/price.js in lib-core and at the top of src/cart.js in app-web. Change nothing else.";
const STOP_GOAL = "Add a one-line comment `// Stop check.` at the top of src/price.js in lib-core and at the top of src/cart.js in app-web. Change nothing else.";

const llama = spawn(SERVER, ["-m", GGUF, "--host", "127.0.0.1", "--port", String(port), "-c", String(CONTEXT), "--jinja", "--offline"], { stdio: ["ignore", "pipe", "pipe"], detached: true });
const llamaLog = [];
llama.stdout.on("data", (chunk) => llamaLog.push(String(chunk)));
llama.stderr.on("data", (chunk) => llamaLog.push(String(chunk)));
const chatPosts = () => llamaLog.join("").split("\n").filter((line) => /launch_slot_: .*processing task/u.test(line)).length;
const stopLlama = () => {
  try {
    process.kill(-llama.pid, "SIGTERM");
  } catch {}
};
process.once("exit", stopLlama);

const fixture = await createAcpHome(port, undefined, { modelProperties: { contextWindow: CONTEXT } });
const reposRoot = join(fixture.home, "repos");
const libCore = join(reposRoot, "lib-core");
const appWeb = join(reposRoot, "app-web");
for (const [dir, files] of [
  [libCore, { "src/price.js": LIB_PRICE, "check.mjs": LIB_CHECK, "package.json": '{ "name": "lib-core", "type": "module", "private": true }\n' }],
  [appWeb, { "src/cart.js": APP_CART, "check.mjs": APP_CHECK, "package.json": '{ "name": "app-web", "type": "module", "private": true }\n' }],
]) {
  await mkdir(join(dir, "src"), { recursive: true });
  for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "Initial commit");
}
const heads = { libCore: git(libCore, "rev-parse", "HEAD"), appWeb: git(appWeb, "rev-parse", "HEAD") };
assert.equal(nodeCheck(libCore).ok, false, "lib-core's check fails before the migration");
assert.equal(nodeCheck(appWeb).ok, false, "app-web's check fails before the migration");
await writeFile(
  join(fixture.home, ".orvlet/v2/setting.json"),
  JSON.stringify({
    chromiumHardwareAcceleration: false,
    companionPetEnabled: false,
    computerUseEnabled: false,
    voiceInputEnabled: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: appWeb, workspacePurpose: "project" }],
    recentProjects: [appWeb],
  }),
);
const tasksDb = join(fixture.home, ".orvlet", "v2", "tasks-index.sqlite");
const taskRows = () => {
  if (!existsSync(tasksDb)) return [];
  const text = execFileSync("sqlite3", ["-readonly", "-json", tasksDb, "SELECT workspace_path, workspace_identity, task_id, mode, created_at FROM tasks WHERE deleted = 0 ORDER BY created_at"], { encoding: "utf8" }).trim();
  return text ? JSON.parse(text) : [];
};
const pipelineDirs = [join(fixture.home, ".orvlet", "migration-pipelines", "v1"), join(fixture.home, "migration-pipelines", "v1")];
const pipelineRecords = async () => {
  const records = [];
  for (const dir of pipelineDirs) {
    for (const name of (await readdir(dir).catch(() => [])).filter((entry) => entry.endsWith(".json"))) {
      records.push(JSON.parse(await readFile(join(dir, name), "utf8")));
    }
  }
  return records.sort((left, right) => left.createdAt - right.createdAt);
};
const pipelineByGoal = async (goal) => (await pipelineRecords()).find((record) => record.goal === goal);
const stageOf = (record, label) => record?.repositories.find((repository) => repository.label === label);

const report = {
  passed: false,
  row: 1324,
  model: GGUF.split("/").at(-1),
  modelSettings: { server: SERVER, context: CONTEXT, jinja: true, offline: true, port, provider: "fixture (openai-chat-completions)" },
  repositories: { libCore, appWeb, initialHeads: heads },
  checks: [],
  approvals: [],
  phases: {},
  rendererErrors: [],
  pageRequests: [],
};
let app, page;
const shot = (name) => page.screenshot({ path: join(output, `${name}.png`) }).catch(() => {});
const launch = async () => {
  ({ app, page } = await launchDesktop(fixture, "Migration acceptance", { backgroundAcceptance: true }));
  page.on("pageerror", (error) => report.rendererErrors.push(String(error)));
  page.on("request", (request) => {
    const url = request.url();
    if (/^https?:/u.test(url) && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/u.test(url)) report.pageRequests.push(url);
  });
};
// The dialog is found by its own Start pipeline button (its accessible name is not reliable while it animates).
const dialog = () => page.getByRole("dialog").filter({ has: page.getByRole("button", { name: "Start pipeline" }) });
const openDialog = async () => {
  if (await dialog().isVisible().catch(() => false)) return;
  for (let attempt = 1; ; attempt++) {
    try {
      const row = page.getByTestId(`workspace-item-${appWeb}`);
      await row.waitFor({ timeout: 45_000 });
      await row.hover();
      await row.getByRole("button", { name: "More", exact: true }).click({ timeout: 5_000 });
      await page.getByTestId("project-menu-multi-repository-migration").click({ timeout: 5_000 });
      await dialog().waitFor({ timeout: 10_000 });
      return;
    } catch (error) {
      if (attempt >= 4) throw error;
      await page.keyboard.press("Escape");
    }
  }
};
const closeDialog = async () => {
  if (!(await dialog().isVisible().catch(() => false))) return;
  // Escape closes the dialog; the footer's Close button is the fallback.
  await page.keyboard.press("Escape");
  if (!(await dialog().waitFor({ state: "hidden", timeout: 3_000 }).then(() => true, () => false))) {
    await dialog().locator("button", { hasText: /^Close$/u }).first().click();
    await dialog().waitFor({ state: "hidden" });
  }
};
const runArticle = (goal) => dialog().locator("article").filter({ hasText: goal });
const stageLine = (goal, label) => runArticle(goal).locator("li").filter({ hasText: `${label}:` });

/** Fills the goal and the two repositories with app-web waiting for lib-core. */
async function preparePlan(goal, { checkCycle = false } = {}) {
  await openDialog();
  await app.evaluate(({ dialog: electronDialog }, path) => {
    electronDialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, libCore);
  await dialog().getByRole("button", { name: "Add repository" }).click();
  await dialog().getByText(libCore, { exact: true }).waitFor();
  const fieldsets = dialog().locator("fieldset");
  await waitFor(async () => (await fieldsets.count()) === 2, "both repositories have dependency choices");
  // The added repository first waits for the previous one (app-web); the reviewed plan is the reverse.
  const appWaitsForLib = fieldsets.nth(0).getByRole("checkbox");
  const libWaitsForApp = fieldsets.nth(1).getByRole("checkbox");
  assert.equal(await libWaitsForApp.getAttribute("data-state"), "checked", "a new repository waits for the previous one by default");
  if (checkCycle) {
    await appWaitsForLib.click();
    await dialog().getByText(/cycle/iu).first().waitFor();
    assert.equal(await dialog().getByRole("button", { name: "Start pipeline" }).isDisabled(), true, "a cyclic plan cannot start");
    report.checks.push("1324 plan: app-web and lib-core waiting for each other is shown as a cycle and Start pipeline is disabled.");
    await libWaitsForApp.click();
  } else {
    await libWaitsForApp.click();
    await appWaitsForLib.click();
  }
  await waitFor(async () => (await libWaitsForApp.getAttribute("data-state")) === "unchecked" && (await appWaitsForLib.getAttribute("data-state")) === "checked", "app-web waits for lib-core");
  const order = (await dialog().getByRole("region", { name: "Execution order" }).locator("li").allInnerTexts()).map((text) => text.trim());
  assert.deepEqual(order, ["lib-core", "app-web"], "the reviewed execution order starts with the prerequisite");
  await dialog().getByRole("textbox", { name: "Migration goal" }).fill(goal);
}

async function startPlan(goal) {
  const tasksBefore = taskRows().length;
  await dialog().getByRole("button", { name: "Start pipeline" }).click();
  const record = await waitFor(async () => (await pipelineByGoal(goal)) ?? false, "the pipeline record", 30_000);
  await runArticle(goal).waitFor();
  return { record, tasksBefore };
}

/** Opens the stage's own task from the dialog and answers its approvals until the stage settles. */
async function driveStage(goal, label, { approve = true, stopWhenAsked = false } = {}) {
  const started = Date.now();
  const withTask = await waitFor(async () => {
    const stage = stageOf(await pipelineByGoal(goal), label);
    return stage?.taskId ? stage : false;
  }, `${label}'s task`, 120_000);
  await openDialog();
  await stageLine(goal, label).getByRole("button", { name: "Open task" }).waitFor({ timeout: 30_000 });
  await stageLine(goal, label).getByRole("button", { name: "Open task" }).click();
  // Opening a task in a repository this home has not trusted yet asks once; the user selected these
  // repositories, so they trust them (folder trust is the user's own decision, never the pipeline's).
  const trust = page.getByRole("button", { name: "Trust", exact: true });
  if (await trust.waitFor({ timeout: 5_000 }).then(() => true, () => false)) {
    report.trusted = [...(report.trusted ?? []), label];
    await trust.click();
    await trust.waitFor({ state: "hidden" });
  }
  await closeDialog();
  await waitFor(async () => (await page.getByRole("button", { name: "Start pipeline" }).count()) === 0, "the migration dialog closed", 10_000);
  await shot(`stage-${label}-${goal.slice(0, 6)}`);
  let approvals = 0;
  let asked = false;
  for (;;) {
    const stage = stageOf(await pipelineByGoal(goal), label);
    if (stage && ["succeeded", "failed", "stopped", "blocked", "needs-attention"].includes(stage.status)) {
      return { stage, approvals, asked, seconds: Math.round((Date.now() - started) / 1000) };
    }
    if (Date.now() - started > STAGE_TIMEOUT_MS) throw new Error(`${label} did not settle within ${STAGE_TIMEOUT_MS} ms (status ${stage?.status})`);
    const panel = page.getByTestId("permission-panel");
    if (await panel.isVisible().catch(() => false)) {
      asked = true;
      const title = (await page.getByTestId("permission-title").innerText().catch(() => "")).trim();
      if (stopWhenAsked) return { stage: withTask, approvals, asked, title, seconds: Math.round((Date.now() - started) / 1000) };
      if (approve && (await approveOnceIfAsked(page))) {
        approvals += 1;
        report.approvals.push({ goal: goal.slice(0, 40), stage: label, title: title.slice(0, 200), at: new Date().toISOString() });
        await delay(500);
        continue;
      }
    }
    await delay(1_000);
  }
}

try {
  for (let ready = 1; ; ready++) {
    const ok = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok).catch(() => false);
    if (ok) break;
    if (ready === 90) throw new Error("llama-server did not become healthy");
    await delay(2_000);
  }
  await launch();
  await page.getByTestId(`workspace-item-${appWeb}`).click();

  // Phase 1 and 2: plan, then run the reviewed migration with the real model.
  await preparePlan(GOAL, { checkCycle: true });
  await shot("plan");
  const { record: first, tasksBefore } = await startPlan(GOAL);
  assert.deepEqual(first.repositoryOrder.map((id) => first.repositories.find((repository) => repository.id === id).label), ["lib-core", "app-web"]);
  assert.equal(first.ownerWorkspacePath, appWeb, "the current project owns the pipeline");
  const postsBefore = chatPosts();
  const libStage = await driveStage(GOAL, "lib-core");
  report.phases.runLibCore = { status: libStage.stage.status, approvals: libStage.approvals, seconds: libStage.seconds };
  assert.equal(libStage.stage.status, "succeeded", `lib-core stage: ${libStage.stage.error ?? libStage.stage.status}`);
  const appStage = await driveStage(GOAL, "app-web");
  report.phases.runAppWeb = { status: appStage.stage.status, approvals: appStage.approvals, seconds: appStage.seconds };
  assert.equal(appStage.stage.status, "succeeded", `app-web stage: ${appStage.stage.error ?? appStage.stage.status}`);
  const finished = await waitFor(async () => {
    const record = await pipelineByGoal(GOAL);
    return record?.status === "completed" ? record : false;
  }, "the completed pipeline", 60_000);
  const lib = stageOf(finished, "lib-core");
  const web = stageOf(finished, "app-web");
  const rows = taskRows();
  const created = rows.slice(tasksBefore);
  report.phases.run = {
    pipelineId: finished.id,
    tasks: created.map((row) => ({ workspace: row.workspace_path, taskId: row.task_id, mode: row.mode })),
    modelPosts: chatPosts() - postsBefore,
    lib: { taskId: lib.taskId, startedAt: lib.startedAt, finishedAt: lib.finishedAt },
    web: { taskId: web.taskId, startedAt: web.startedAt, finishedAt: web.finishedAt },
  };
  assert.equal(created.length, 2, "exactly one task per repository");
  assert.deepEqual(created.map((row) => row.workspace_path), [libCore, appWeb], "each task belongs to its own repository, created in order");
  assert.deepEqual(created.map((row) => row.task_id), [lib.taskId, web.taskId], "the pipeline records the tasks it created");
  assert.ok(created.every((row) => row.mode === "build"), "both tasks ask before changes");
  assert.ok(lib.finishedAt <= web.startedAt, "app-web started only after lib-core finished");
  assert.ok(libStage.approvals >= 1 && appStage.approvals >= 1, "each repository's edits were approved in its own task");
  report.checks.push(`1324 run: Start pipeline created ${created.length} ordinary build-mode tasks, lib-core then app-web (app-web started ${Math.round((web.startedAt - lib.finishedAt) / 1000)} s after lib-core finished), each in its own repository; ${libStage.approvals} and ${appStage.approvals} edits were approved with Allow once in each task's own view.`);
  const libCheck = nodeCheck(libCore);
  const webCheck = nodeCheck(appWeb);
  report.phases.run.checks = { libCore: libCheck, appWeb: webCheck };
  assert.ok(libCheck.ok, `lib-core check: ${libCheck.output}`);
  assert.ok(webCheck.ok, `app-web check: ${webCheck.output}`);
  assert.equal(git(libCore, "rev-parse", "HEAD"), heads.libCore, "lib-core has no new commit");
  assert.equal(git(appWeb, "rev-parse", "HEAD"), heads.appWeb, "app-web has no new commit");
  report.phases.run.diffStat = { libCore: git(libCore, "diff", "--stat"), appWeb: git(appWeb, "diff", "--stat") };
  report.checks.push("1324 run: after the model's edits both repositories' own checks pass (lib-core exports formatAmount and no formatPrice; app-web imports and calls formatAmount with unchanged totals); neither repository has a new commit.");
  // The downstream prompt carried the upstream summary as escaped reference data.
  await openDialog();
  await stageLine(GOAL, "app-web").getByRole("button", { name: "Open task" }).click();
  await closeDialog();
  const prompt = page.getByText("<untrusted-prerequisite-reference-data>", { exact: false }).first();
  await prompt.waitFor({ timeout: 30_000 });
  const promptText = await page.locator("body").innerText();
  assert.match(promptText, /"repository":"lib-core"/u, "the app-web prompt names lib-core's summary");
  report.checks.push("1324 run: the app-web task's prompt carries lib-core's final answer as JSON reference data inside the untrusted-prerequisite block, after the authoritative goal.");
  await shot("run-complete");

  // Phase 3: restart while the first task of a second pipeline waits for approval.
  // Put the first migration's edits aside so the second goal starts from clean trees.
  git(libCore, "stash", "-q");
  git(appWeb, "stash", "-q");
  await closeDialog();
  await preparePlan(RESTART_GOAL);
  const { tasksBefore: restartTasksBefore } = await startPlan(RESTART_GOAL);
  const waiting = await driveStage(RESTART_GOAL, "lib-core", { stopWhenAsked: true });
  assert.ok(waiting.asked, "the lib-core task asked for approval before the restart");
  const beforeRestart = await pipelineByGoal(RESTART_GOAL);
  const recordedTask = stageOf(beforeRestart, "lib-core").taskId;
  await shot("restart-waiting-approval");
  await quitDesktop(app);
  app = null;
  const afterQuit = await pipelineByGoal(RESTART_GOAL);
  report.phases.restart = { pipelineId: afterQuit.id, recordedTask, permissionTitle: waiting.title, statusAfterQuit: afterQuit.status, stageAfterQuit: stageOf(afterQuit, "lib-core").status, leaseAfterQuit: afterQuit.runnerLease ?? null };
  await launch();
  await page.getByTestId(`workspace-item-${appWeb}`).click();
  await openDialog();
  await runArticle(RESTART_GOAL).waitFor();
  report.phases.restart.listedAfterRelaunch = (await runArticle(RESTART_GOAL).innerText()).replace(/\s+/gu, " ").slice(0, 300);
  // The previous Host's lease expires within a minute; Resume is refused by the lease fence until then.
  const lease = afterQuit.runnerLease;
  if (lease && lease.expiresAt > Date.now()) await delay(Math.min(65_000, lease.expiresAt - Date.now() + 1_000));
  const resumeButton = runArticle(RESTART_GOAL).getByRole("button", { name: "Resume" });
  const settled = await waitFor(async () => {
    const record = await pipelineByGoal(RESTART_GOAL);
    const stage = stageOf(record, "lib-core");
    if (stage && !["running", "creating", "submitting"].includes(stage.status)) return record;
    if (await resumeButton.isVisible().catch(() => false)) await resumeButton.click().catch(() => {});
    // A resumed task that still waits for the user is answered in its own view.
    if (await page.getByTestId("permission-panel").isVisible().catch(() => false)) {
      if (await approveOnceIfAsked(page)) report.approvals.push({ goal: "restart", stage: "lib-core", at: new Date().toISOString() });
    }
    return false;
  }, "the recovered stage outcome", STAGE_TIMEOUT_MS);
  const recoveredLib = stageOf(settled, "lib-core");
  const restartRows = taskRows().slice(restartTasksBefore);
  report.phases.restart.recoveredStatus = { pipeline: settled.status, libCore: recoveredLib.status, error: recoveredLib.error ?? null, appWeb: stageOf(settled, "app-web").status };
  report.phases.restart.tasksCreated = restartRows.map((row) => ({ workspace: row.workspace_path, taskId: row.task_id }));
  assert.equal(recoveredLib.taskId, recordedTask, "recovery kept the recorded task");
  assert.equal(restartRows.filter((row) => row.workspace_path === libCore).length, 1, "no replacement lib-core task was created");
  if (recoveredLib.status === "succeeded") {
    const done = await waitFor(async () => {
      const record = await pipelineByGoal(RESTART_GOAL);
      if (["completed", "failed", "needs-attention", "stopped"].includes(record?.status)) return record;
      const web = stageOf(record, "app-web");
      if (web?.taskId && (await page.getByTestId("permission-panel").isVisible().catch(() => false))) await approveOnceIfAsked(page);
      return false;
    }, "the recovered pipeline", STAGE_TIMEOUT_MS);
    report.phases.restart.final = done.status;
  } else {
    assert.ok(["stopped", "needs-attention", "failed"].includes(recoveredLib.status), `a recovered stage settles truthfully (${recoveredLib.status})`);
    assert.equal(stageOf(settled, "app-web").taskId, undefined, "the downstream repository got no task after an unfinished prerequisite");
    assert.equal(git(appWeb, "status", "--porcelain"), "", "app-web is untouched");
  }
  report.checks.push(`1324 restart: the app was quit while lib-core's task waited for approval; after relaunch the pipeline was listed from its record, Resume ${lease ? "waited for the previous Host's lease to expire, then " : ""}re-read the recorded task ${recordedTask} without creating a replacement, and the stage settled as "${recoveredLib.status}"${recoveredLib.error ? ` ("${recoveredLib.error}")` : ""}; downstream app-web ${stageOf(settled, "app-web").taskId ? "continued" : "got no task"}.`);
  await shot("restart-recovered");

  // Phase 4: stop a third pipeline while its first task waits for approval.
  git(libCore, "checkout", "-q", "--", ".");
  git(appWeb, "checkout", "-q", "--", ".");
  await closeDialog();
  await preparePlan(STOP_GOAL);
  const { tasksBefore: stopTasksBefore } = await startPlan(STOP_GOAL);
  const stopWaiting = await driveStage(STOP_GOAL, "lib-core", { stopWhenAsked: true });
  assert.ok(stopWaiting.asked, "the lib-core task asked for approval before Stop");
  await openDialog();
  await runArticle(STOP_GOAL).getByRole("button", { name: "Stop" }).click();
  const stopped = await waitFor(async () => {
    const record = await pipelineByGoal(STOP_GOAL);
    return ["stopped", "needs-attention", "failed"].includes(record?.status) ? record : false;
  }, "the stopped pipeline", 120_000);
  const stopRows = taskRows().slice(stopTasksBefore);
  report.phases.stop = { status: stopped.status, libCore: stageOf(stopped, "lib-core").status, appWeb: stageOf(stopped, "app-web").status, tasksCreated: stopRows.length };
  assert.equal(stopped.status, "stopped", "Stop ends the pipeline as stopped");
  assert.equal(stageOf(stopped, "lib-core").status, "stopped", "the running stage is stopped");
  assert.equal(stageOf(stopped, "app-web").status, "blocked", "the queued stage is blocked");
  assert.equal(stageOf(stopped, "app-web").taskId, undefined, "the queued stage never got a task");
  assert.equal(stopRows.length, 1, "Stop created no further task");
  assert.equal(git(appWeb, "status", "--porcelain"), "", "app-web is untouched after Stop");
  await delay(5_000);
  assert.equal(taskRows().length, stopTasksBefore + 1, "no task is started after Stop");
  report.checks.push("1324 stop: Stop while lib-core's task waited for approval ended the pipeline as stopped, the lib-core stage stopped, app-web blocked with no task and no file change, and no task was started afterwards.");
  await shot("stopped");

  assert.deepEqual(report.pageRequests, [], `no request left loopback: ${report.pageRequests.slice(0, 3)}`);
  report.modelPosts = chatPosts();
  report.passed = true;
} catch (error) {
  report.error = String(error?.stack ?? error);
  if (page) await shot("failure");
  throw error;
} finally {
  report.pipelines = (await pipelineRecords().catch(() => [])).map((record) => ({
    id: record.id,
    goal: record.goal.slice(0, 60),
    status: record.status,
    stages: record.repositories.map((repository) => ({ label: repository.label, status: repository.status, taskId: repository.taskId ?? null, error: repository.error ?? null })),
  }));
  if (app) await quitDesktop(app).catch(() => {});
  stopLlama();
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, error: report.error?.slice(0, 400) }));
}
