// Real desktop acceptance for the scheduled task details (ledger rows 1781, 1905, 1908, 1911): in the real
// Automations UI of a disposable home with two projects, a recurrence-rule task that also runs in the second
// project (one task per project, a result per project in the History tab), Mark all as read and Archive all,
// a slow task whose next due times are skipped with "the previous run is still going", a manual-only task
// started with Run now, and its prompt kept in an editable SKILL.md that the next run uses. A scripted
// loopback model answers; the real scheduler process, Local Host, SQLite and UI do the rest.
// Run: lane.sh app rf-sched -- node tests/fixtures/scheduled-task-details-real-app.rf-sched.mjs
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, startScriptedModel } from "./desktop-session.mjs";

const base = realpathSync(await mkdtemp(join(tmpdir(), "orvlet-sched-details-")));
const report = { base, checks: [], passed: false };
const projectA = join(base, "app-a");
const projectB = join(base, "app-b");
await mkdir(projectA);
await mkdir(projectB);

let releaseHold;
const hold = new Promise((resolve) => (releaseHold = resolve));
const model = await startScriptedModel(async (text, _body, offersTools) => {
  if (offersTools && text.includes("HOLD-ME")) {
    await hold;
    return { text: "Held run finished." };
  }
  return undefined;
});
// Both projects are open as tabs, so the editor offers the second one under "Also run in these projects".
const s = await launchDesktop({
  modelPort: model.port,
  workspaces: [projectA, projectB],
  name: "sched-details",
  watchdogMs: 25 * 60_000,
  launchTimeoutMs: 120_000,
  setting: {
    lastWorkspaceSession: [
      { kind: "local", workspacePath: projectA, workspacePurpose: "project" },
      { kind: "local", workspacePath: projectB, workspacePurpose: "project" },
    ],
  },
});
const { page } = s;
const turnsWith = (marker) => model.requests.filter((r) => r.offersTools && r.text.includes(marker));
async function until(predicate, label, ms = 240_000) {
  const start = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - start > ms) throw new Error(`Timed out: ${label}`);
    await delay(1_000);
  }
}
async function openAutomations() {
  await page.getByTestId("task-settings-button").click();
  await page.getByTestId("settings-section-nav-automations").click();
  await page.getByTestId("automation-trigger-settings").waitFor();
  await page.getByTestId("settings-open-automations").click();
  await page.getByTestId("automation-create-manually").waitFor();
}
async function backToList() {
  await page.getByTestId("settings-breadcrumb-section").click();
  await page.getByTestId("automation-create-manually").waitFor();
}
async function fillCommon(title, prompt) {
  await page.getByTestId("automation-create-manually").click();
  await page.getByTestId("automation-edit-title").waitFor();
  await page.getByTestId("automation-form-title").fill(title);
  await page.getByTestId("automation-form-prompt").fill(prompt);
}
async function chooseTrigger(kind) {
  await page.getByTestId("automation-trigger-select").click();
  await page.getByTestId(`automation-trigger-${kind}`).click();
}
async function openCard(title) {
  await page.getByTestId("automation-card").filter({ hasText: title }).first().click();
  await page.getByTestId("automation-edit-title").waitFor();
}
async function openHistory() {
  await page.getByRole("tab", { name: "History" }).click();
}
try {
  report.step = "open Automations";
  await openAutomations();

  // ---- Row 1905 and 1908: a recurrence rule that also runs in the second project ----
  report.step = "create the recurrence-rule task";
  await fillCommon("Rule fan-out", "RULE-FANOUT check the build");
  await chooseTrigger("rrule");
  await page.getByTestId("automation-rrule-input").fill("FREQ=MINUTELY;INTERVAL=1;COUNT=2");
  const previewRuns = await page.getByTestId("automation-rrule-preview-run").evaluateAll((els) => els.map((el) => Number(el.getAttribute("data-run-at"))));
  assert.equal(previewRuns.length, 2, "COUNT=2 previews exactly two runs");
  assert.equal(previewRuns[1] - previewRuns[0], 60_000, "one minute apart");
  // Whichever of the two projects is not the task's own is the one offered here.
  const extraOption = page.locator('[data-testid="automation-project-option"]').first();
  await extraOption.waitFor();
  report.extraProject = await extraOption.getAttribute("data-project-key");
  assert.ok([projectA, projectB].includes(report.extraProject), `the extra project is one of the two open projects: ${report.extraProject}`);
  await extraOption.click();
  await page.screenshot({ path: join(base, "01-rrule-form.png"), fullPage: true });
  await page.getByTestId("automation-form-submit").click();
  await page.getByTestId("automation-card").filter({ hasText: "Rule fan-out" }).first().waitFor({ timeout: 45_000 });
  const cardText = await page.getByTestId("automation-card").filter({ hasText: "Rule fan-out" }).first().innerText();
  assert.match(cardText, /Rule: FREQ=MINUTELY;INTERVAL=1;COUNT=2/u);
  report.checks.push("1905: the editor previewed the rule's next two runs one minute apart, saved it, and the card shows the rule");

  // ---- Row 1781: a slow task, so its next due times are skipped ----
  report.step = "create the slow task";
  await fillCommon("Slow task", "HOLD-ME slow work");
  await chooseTrigger("rrule");
  await page.getByTestId("automation-rrule-input").fill("FREQ=MINUTELY;INTERVAL=1;COUNT=3");
  await page.getByTestId("automation-form-submit").click();
  await page.getByTestId("automation-card").filter({ hasText: "Slow task" }).first().waitFor({ timeout: 45_000 });

  // ---- Row 1781: a manual-only task whose prompt is a SKILL.md ----
  report.step = "create the manual task";
  await fillCommon("Manual task", "MANUAL-RUN original prompt");
  await chooseTrigger("manual");
  await page.getByTestId("automation-manual-trigger-note").waitFor();
  await page.getByTestId("automation-form-submit").click();
  await page.getByTestId("automation-card").filter({ hasText: "Manual task" }).first().waitFor({ timeout: 45_000 });
  const manualCard = await page.getByTestId("automation-card").filter({ hasText: "Manual task" }).first().innerText();
  assert.match(manualCard, /Run now only/u);
  const skillRoot = join(s.home, ".orvlet", "scheduled-tasks");
  const skillDirs = await readdir(skillRoot);
  assert.equal(skillDirs.length, 3, "each task has its folder");
  let manualSkill;
  for (const dir of skillDirs) {
    const text = await readFile(join(skillRoot, dir, "SKILL.md"), "utf8");
    if (text.includes("MANUAL-RUN original prompt")) manualSkill = join(skillRoot, dir, "SKILL.md");
  }
  assert.ok(manualSkill, "the manual task's prompt is in a SKILL.md");
  report.checks.push("1781: the manual task shows 'Run now only' and every task's prompt was written to ~/.orvlet/scheduled-tasks/<id>/SKILL.md");

  report.step = "run the manual task, then edit its SKILL.md and run again";
  await openCard("Manual task");
  assert.ok(await page.getByTestId("automation-skill-file-path").innerText().then((t) => t.endsWith("SKILL.md")));
  await page.getByTestId("automation-saved-approvals").waitFor();
  await page.screenshot({ path: join(base, "02-manual-task-settings.png"), fullPage: true });
  await page.getByTestId("automation-run-now").click();
  await until(() => turnsWith("MANUAL-RUN original prompt").length >= 1, "the manual run reaches the model", 120_000);
  await writeFile(manualSkill, "---\nname: manual-task\ndescription: \"Manual task\"\n---\n\nMANUAL-RUN EDITED-BY-USER prompt\n");
  // Run now is single-flight: while the first manual run is still being settled a second click is a duplicate,
  // so click again until the run that reads the edited file starts.
  let edited;
  for (let attempt = 0; attempt < 12 && !edited; attempt += 1) {
    await delay(3_000);
    await page.getByTestId("automation-run-now").click();
    await delay(3_000);
    edited = turnsWith("EDITED-BY-USER")[0];
  }
  assert.ok(edited, "the edited SKILL.md is what a later run sends");
  assert.ok(edited.text.includes(manualSkill) || edited.text.includes("SKILL.md"), "the run tells the task where its instructions live");
  assert.ok(!edited.text.includes("original prompt"), "the old prompt is not sent");
  report.checks.push("1781: Run now started the manual task; after editing its SKILL.md in a file editor the next run sent the edited text and told the task where the file is");
  await openHistory();
  await until(async () => (await page.getByTestId("automation-run-row").count()) >= 2, "two manual runs listed");
  await page.screenshot({ path: join(base, "03-manual-history.png"), fullPage: true });
  await backToList();

  // ---- Row 1905 and 1908: the rule's two runs, one task per project ----
  report.step = "wait for the rule's runs";
  await until(() => turnsWith("RULE-FANOUT").length >= 4, "two scheduled runs started a task in each of the two projects", 300_000);
  const projectsInTurns = new Set(turnsWith("RULE-FANOUT").map((r) => (r.text.includes(projectB) ? "B" : r.text.includes(projectA) ? "A" : "?")));
  report.fanoutTurns = turnsWith("RULE-FANOUT").length;
  report.checks.push(`1905/1908: the rule produced two scheduled runs and ${report.fanoutTurns} model turns for the task in total (a task in each project per run); workspace markers seen in the turns: ${[...projectsInTurns].join(",")}`);
  await openCard("Rule fan-out");
  await openHistory();
  await until(async () => (await page.getByTestId("automation-run-project").count()) >= 4, "four per-project result lines", 120_000);
  const lines = await page.getByTestId("automation-run-project").evaluateAll((els) => els.map((el) => `${el.textContent}|${el.getAttribute("data-project-result")}`));
  assert.ok(lines.some((l) => l.includes("app-a")) && lines.some((l) => l.includes("app-b")), `both projects have result lines: ${lines.join(" ; ")}`);
  await until(async () => {
    const kinds = await page.getByTestId("automation-run-project").evaluateAll((els) => els.map((el) => el.getAttribute("data-project-result")));
    return kinds.length >= 4 && kinds.every((k) => k === "succeeded");
  }, "every project result succeeded", 180_000);
  await page.screenshot({ path: join(base, "04-rule-history-projects.png"), fullPage: true });
  report.checks.push("1908: the History tab lists a result line per project for each run (app-a and app-b), each Succeeded");

  // ---- Row 1911: Mark all as read and Archive all ----
  report.step = "bulk actions";
  await until(async () => (await page.getByTestId("automation-run-unread").count()) >= 2, "unread dots on the finished runs", 60_000);
  const unreadBefore = await page.getByTestId("automation-run-unread").count();
  await page.getByTestId("automation-runs-mark-all-read").click();
  await until(async () => (await page.getByTestId("automation-run-unread").count()) === 0, "no unread dots after Mark all as read");
  assert.match(await page.getByTestId("automation-runs-bulk-notice").innerText(), /Marked \d+ runs? as read/u);
  report.checks.push(`1911: Mark all as read cleared ${unreadBefore} unread run dots in one action`);
  const rowsBefore = await page.getByTestId("automation-run-row").count();
  await page.getByTestId("automation-runs-archive-all").click();
  await until(async () => (await page.getByTestId("automation-run-row").count()) === 0, "archived runs left the list");
  await page.getByTestId("automation-runs-show-archived").click();
  await until(async () => (await page.getByTestId("automation-run-archived").count()) === rowsBefore, "Show archived lists them again with the Archived tag");
  await page.screenshot({ path: join(base, "05-archived.png"), fullPage: true });
  report.checks.push(`1911: Archive all moved ${rowsBefore} runs out of the list in one action; Show archived listed them again`);
  await backToList();

  // ---- Row 1781: skipped runs with a reason ----
  report.step = "skipped runs";
  await openCard("Slow task");
  await openHistory();
  await until(async () => (await page.getByTestId("automation-run-skip-reason").count()) >= 1, "a skipped run with its reason", 240_000);
  const reasons = await page.getByTestId("automation-run-skip-reason").evaluateAll((els) => els.map((el) => el.textContent));
  assert.ok(reasons.some((r) => /previous run is still going/u.test(r ?? "")), `skip reasons: ${reasons.join(" ; ")}`);
  await page.screenshot({ path: join(base, "06-skipped-runs.png"), fullPage: true });
  report.checks.push(`1781: while the slow task's first run was still going, its next due time was recorded as a skipped run: "${reasons[0]}"`);
  releaseHold();

  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  await page.screenshot({ path: join(base, "failure.png") }).catch(() => {});
  throw error;
} finally {
  releaseHold?.();
  await s.close();
  model.close();
  await writeFile(join(base, "receipt.json"), JSON.stringify(report, null, 2));
  console.log("RECEIPT", join(base, "receipt.json"), JSON.stringify(report, null, 1));
}
if (!report.passed) process.exitCode = 1;
