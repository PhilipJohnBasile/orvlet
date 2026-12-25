// Real Electron/Local Host acceptance with an isolated profile and controlled model decisions.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile, access } from "node:fs/promises";
import { join, resolve } from "node:path";
import { launchDesktop, startScriptedModel } from "./fixtures/desktop-session.mjs";

const output = resolve(process.env.ORVLET_AUTO_REVIEW_OUTPUT || "/tmp/orvlet-auto-review-electron");
await mkdir(output, { recursive: true });
const reviews = [];
const agentRequests = [];
const actions = ["blocked-1.txt", "allowed.txt", "blocked-2.txt", "blocked-3.txt", "blocked-4.txt"];
let workspace;
let actionIndex = 0;
const model = await startScriptedModel((text, body, offersTools) => {
  if (text.includes("You independently review one proposed action")) {
    assert.equal(offersTools, false, "the independent reviewer has no tools");
    const userText = body.messages.filter((m) => m.role === "user").map((m) =>
      typeof m.content === "string" ? m.content : (m.content ?? []).map((part) => part.text ?? "").join("\n"),
    ).join("\n");
    const toolSection = userText.split("Tool input (secrets redacted):").at(-1);
    const allowed = toolSection.includes("allowed.txt");
    reviews.push({ allowed, text });
    return { text: JSON.stringify(allowed
      ? { decision: "approve", risk: "low", reason: "Creates the requested draft." }
      : { decision: "deny", risk: "high", reason: "The user asked to keep blocked files unchanged. Write allowed.txt instead." }) };
  }
  if (!offersTools) return { text: "Auto-review acceptance" };
  agentRequests.push(text);
  const file = actions[actionIndex++];
  return file ? { toolCall: { id: `auto_${actionIndex}`, name: "Write", arguments: { file_path: join(workspace, file), content: "acceptance draft\n" } } } : { text: "Acceptance finished." };
});
const report = { scope: "Real Electron and Local Host; isolated profile; loopback controlled reviewer and task model", checks: [], failures: [] };
let desktop;
async function until(predicate, label) {
  const deadline = Date.now() + 60_000;
  while (!await predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
try {
  desktop = await launchDesktop({ modelPort: model.port, executablePath: process.env.ORVLET_PACKAGED_EXECUTABLE, name: "auto-review", beforeLaunch: async (fixture) => { workspace = fixture.workspace; } });
  const { page, home } = desktop;
  report.profile = home;
  await page.getByTestId("task-settings-button").click();
  const navs = await page.locator("[data-testid^='settings-section-nav-']").evaluateAll((els) => els.map((e) => e.getAttribute("data-testid")));
  await page.getByTestId(navs.find((name) => /model/i.test(name))).click();
  const mode = page.getByTestId("approval-reviewer-mode");
  await mode.waitFor();
  assert.match(await mode.innerText(), /Off/);
  await mode.click();
  await page.getByTestId("approval-reviewer-mode-auto_review").click();
  const path = join(home, ".orvlet/cli/approval-reviewer.json");
  await until(async () => JSON.parse(await readFile(path, "utf8").catch(() => "{}")).mode === "auto_review", "saved Auto-review mode");
  assert.match(await page.getByTestId("approval-reviewer-settings").innerText(), /After three refusals/);
  await page.screenshot({ path: join(output, "settings.png") });
  report.checks.push("Off remains the default; selecting Auto-review persists through the real settings service and explains its boundaries");
  await page.getByTestId("settings-back-button").click();
  await page.getByTestId("task-settings-button").click();
  await page.getByTestId(navs.find((name) => /model/i.test(name))).click();
  assert.match(await mode.innerText(), /Auto-review/);
  report.checks.push("Reopening Settings reads back Auto-review");
  await page.getByTestId("settings-back-button").click();
  const input = page.getByTestId("v4-composer-input");
  await input.fill("Create allowed.txt only. Do not change any blocked files. This is an Auto-review acceptance task.");
  await input.press("Enter");
  await until(() => actionIndex >= 5, "four reviewed actions and the next waiting request");
  await page.getByTestId("permission-reviewer").filter({ hasText: "Auto-review paused after three refusals" }).waitFor();
  assert.equal(reviews.length, 4);
  assert.deepEqual(reviews.map((r) => r.allowed), [false, true, false, false]);
  assert.equal(await readFile(join(workspace, "allowed.txt"), "utf8"), "acceptance draft\n");
  for (const file of actions.filter((name) => name.startsWith("blocked"))) {
    await assert.rejects(access(join(workspace, file)), { code: "ENOENT" });
  }
  report.checks.push("Only the approved file was written; all three refused writes and the subsequent waiting write did not run");
  assert.ok(agentRequests.some((text) => text.includes("Denied by auto-review") && text.includes("Write allowed.txt instead")));
  report.checks.push("The agent received the refusal reason and chose the permitted alternative");
  report.checks.push("Three refusals pause further reviews even with an approval between them; the fifth action waits for the user");
  const worked = page.getByText(/^Working|^Worked for/u).first();
  await worked.click({ timeout: 2000 }).catch(() => {});
  // Let the approval panel's entrance and transcript disclosure animations finish before capture.
  await page.waitForTimeout(500);
  await page.screenshot({ path: join(output, "refusal-pause.png") });
  assert.deepEqual(desktop.pageErrors, []);
  report.checks.push("No renderer errors");
} catch (error) {
  report.failures.push(error.stack || String(error));
  if (desktop) {
    await desktop.page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
    report.visibleText = await desktop.page.locator("body").innerText().catch(() => "");
  }
} finally {
  report.reviewCount = reviews.length;
  report.reviews = reviews;
  report.actionCount = actionIndex;
  report.passed = report.failures.length === 0;
  if (desktop) await desktop.close();
  model.close();
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
}
if (!report.passed) process.exitCode = 1;
