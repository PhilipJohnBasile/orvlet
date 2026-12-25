// Rows 3025, 3065 and 3027 in the peer-environments fixture: the composer's machine chip (auto choice, override, send to the
// other machine, local control) and an agent's app_delegate_task with the parent woken by the result. Split from the main
// fixture file so each stays under the line limit.
import assert from "node:assert/strict";
import { join } from "node:path";
import { openReviewWorktrees } from "./worktree-real-app-helpers.mjs";

export async function composerAndDelegation({ page, check, waitFor, report, workspace, directory, linkPeer, linkedId, model, markRemoteDone }) {
  // Rows 3025 and 3065: the composer's machine chip. Auto-balance is on and two machines are connected.
  await page.keyboard.press("Escape");
  await page.getByTestId("task-new-button").first().click();
  const chip = page.getByTestId("composer-machine-chip");
  await chip.waitFor({ timeout: 30_000 });
  const chipText = await chip.innerText();
  assert.equal(await chip.getAttribute("data-source"), "auto", `the draft's machine was chosen automatically: ${chipText}`);
  const firstChoice = await chip.getAttribute("data-machine");
  await page.waitForTimeout(1500);
  assert.equal(await chip.getAttribute("data-machine"), firstChoice, "the draft keeps its machine while the composer stays open");
  await page.screenshot({ path: join(directory, "composer-machine-auto.png") });
  check("row3025: with auto-balance on and two machines the new-task composer shows an automatically chosen machine and keeps it for the draft", { chipText, firstChoice });
  await chip.click();
  await page.getByTestId(`composer-machine-option-${linkedId}`).click();
  await waitFor(async () => (await chip.getAttribute("data-source")) === "manual" && (await chip.getAttribute("data-machine")) === linkedId, "override to the linked machine", 15_000);
  check("row3025: the person overrode the machine for this draft", { chipText: await chip.innerText() });
  // Row 3065: choosing a branch, then a worktree, for this draft keeps it on the linked machine.
  await chip.evaluate((element) => { element.dataset.stale = "1"; });
  await page.locator("button:has([data-branch-switcher-primary-icon])").first().click();
  await page.getByRole("option", { name: /feature-3065/u }).click();
  await waitFor(async () => (await page.locator("button:has([data-branch-switcher-primary-icon])").first().innerText()).includes("feature-3065"), "the draft's branch switched", 30_000);
  assert.equal(await chip.getAttribute("data-machine"), linkedId, "the machine did not change with the branch");
  assert.equal(await chip.getAttribute("data-source"), "manual");
  await page.screenshot({ path: join(directory, "composer-machine-branch.png") });
  check("row3065: choosing another branch for the draft kept it on the linked machine (manual choice kept)", { chipText: await chip.innerText() });
  const sidePane = await openReviewWorktrees(page);
  await sidePane.getByTestId("git-new-worktree-task").click();
  await page.getByTestId("git-new-worktree-dialog").waitFor({ timeout: 20_000 });
  await page.locator("#git-worktree-title").fill("placed draft 3065");
  await page.getByTestId("git-new-worktree-create").click();
  const worktreeChip = page.getByTestId("composer-machine-chip");
  await page.getByText(/orvlet\/placed-draft-3065/u).first().waitFor({ timeout: 90_000 });
  report.worktreeComposerRemounted = (await worktreeChip.getAttribute("data-stale")) === null;
  await waitFor(async () => (await worktreeChip.getAttribute("data-machine")) === linkedId, "the worktree draft stays on the linked machine", 20_000);
  assert.equal(await worktreeChip.getAttribute("data-source"), "manual", "the person's manual choice carried to the worktree draft");
  await page.screenshot({ path: join(directory, "composer-machine-worktree.png") });
  check("row3065: choosing a worktree for the draft (New worktree task) opened it as its own project and the draft stayed on the linked machine (manual choice kept)", { chipText: await worktreeChip.innerText(), workspace, remounted: report.worktreeComposerRemounted });
  // Send on the other machine: it starts there as an ordinary thread (the host lists the project under this Mac's folder name).
  await linkPeer.setStartProjects([{ workspace: "/Users/me/app", remote: false, name: "project" }]);
  await page.getByTestId("v4-composer-input").click();
  await page.keyboard.type("Composer placed task");
  await page.keyboard.press("Enter");
  await waitFor(async () => linkPeer.getState().activity.some((entry) => entry.action === "start"), "the host saw an ordinary start from the composer", 30_000);
  check("row3065: sending a draft placed on the linked machine started an ordinary thread there", { activity: linkPeer.getState().activity.length });
  // Control: an existing thread never shows the chip.
  const localChip = page.getByTestId("composer-machine-chip");
  await localChip.waitFor({ timeout: 15_000 });
  await localChip.click();
  await page.getByTestId("composer-machine-option-local").evaluate((el) => el.click());
  await waitFor(async () => (await localChip.getAttribute("data-machine")) === "local", "override back to this Mac", 15_000);
  await page.getByTestId("v4-composer-input").click();
  await page.keyboard.type("Local thread control");
  await page.keyboard.press("Enter");
  await page.locator("[data-task-item-key]").first().waitFor({ timeout: 60_000 });
  await page.locator("[data-task-item-key]").first().click();
  await page.getByTestId("v4-composer-input").waitFor({ timeout: 15_000 });
  assert.equal(await page.getByTestId("composer-machine-chip").count(), 0, "an existing thread has no machine chip and does not move");
  check("row3065: control: an existing thread shows no machine chip");

  // Row 3027: an agent calls app_delegate_task; the work runs on the linked machine and the parent thread is woken with the result.
  await page.getByTestId("task-new-button").first().click();
  const parentChip = page.getByTestId("composer-machine-chip");
  await parentChip.waitFor({ timeout: 30_000 });
  await parentChip.click();
  await page.getByTestId("composer-machine-option-local").evaluate((el) => el.click());
  await waitFor(async () => (await parentChip.getAttribute("data-machine")) === "local", "parent draft stays on this Mac", 15_000);
  const startsBefore = linkPeer.getState().activity.filter((entry) => entry.action === "start").length;
  await page.getByTestId("v4-composer-input").click();
  await page.keyboard.type("[[DELEGATE]] hand this off");
  await page.keyboard.press("Enter");
  const panel = page.locator('[data-testid="permission-panel"][data-approval-keys="armed"]');
  let approvalText = "";
  const startedCount = () => linkPeer.getState().activity.filter((entry) => entry.action === "start").length;
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline && startedCount() <= startsBefore) {
    if (await panel.count()) {
      approvalText = await panel.innerText();
      assert.match(approvalText, /Linked Mac/u);
      assert.match(approvalText, /Summarise the repo for the parent/u);
      await page.screenshot({ path: join(directory, "delegate-approval.png") });
      await panel.locator('[data-permission-option-kind="allowOnce"]').first().click();
    }
    await page.waitForTimeout(300);
  }
  if (startedCount() <= startsBefore) {
    const toolMessages = model.turnRequests.flatMap((request) => (request.messages ?? []).filter((m) => m.role === "tool")).map((m) => JSON.stringify(m).slice(0, 600));
    throw new Error(`the delegation never started; tool results seen by the model: ${toolMessages.join(" | ")}`);
  }
  assert.ok(approvalText, "the person was asked before the agent delegated");
  check("row3027: the agent's app_delegate_task (approved by the person, machine and message shown) started an ordinary thread on the linked environment", { approvalText: approvalText.slice(0, 300) });
  markRemoteDone();
  await page.getByText("WAKE-RECEIVED", { exact: false }).first().waitFor({ timeout: 120_000 });
  await page.screenshot({ path: join(directory, "delegate-woken.png") });
  check("row3027: when the delegated task ended the parent thread was woken with its result and answered");
  const wokeRequest = model.turnRequests.find((request) => JSON.stringify(request).includes("The task you delegated"));
  assert.ok(wokeRequest && JSON.stringify(wokeRequest).includes("Summary: three packages, all green."), "the wake message carried the remote result");
  check("row3027: the model received the delegated task's result in the wake message");

  await page.getByTestId("app-menu-trigger").click();
  await page.getByTestId("remote-sheet-open").click();
  await page.getByTestId("remote-sheet-tab-remote").click();
  // Row 3025/3065 fallback: with every machine set to Manual only there is nothing eligible, so the composer must ask.
  await page.getByTestId("peer-local-placement").scrollIntoViewIfNeeded();
  await page.getByTestId("peer-local-placement").click();
  await page.getByRole("option", { name: "Manual only" }).click();
  await page.getByTestId(`peer-placement-${linkedId}`).click();
  await page.getByRole("option", { name: "Manual only" }).click();
  await page.keyboard.press("Escape");
  await page.getByTestId("task-new-button").first().click();
  const manualChip = page.getByTestId("composer-machine-chip");
  await manualChip.waitFor({ timeout: 30_000 });
  await waitFor(async () => (await manualChip.getAttribute("data-source")) === "none", "no machine is chosen automatically", 20_000);
  assert.match(await manualChip.innerText(), /Choose a machine/u);
  await page.getByTestId("v4-composer-input").click();
  await page.keyboard.type("Needs a machine first");
  await page.keyboard.press("Enter");
  await page.getByText("Choose which machine this thread runs on first.", { exact: false }).first().waitFor({ timeout: 15_000 });
  assert.equal(await page.getByTestId("v4-composer-input").innerText().then((text) => text.includes("Needs a machine first")), true, "the draft is kept, not sent");
  await page.screenshot({ path: join(directory, "composer-machine-manual.png") });
  check("row3025: with every machine set to Manual only the composer asked the person to choose, kept the draft and did not send");
  await page.keyboard.press("Escape");
  await page.getByTestId("app-menu-trigger").click();
  await page.getByTestId("remote-sheet-open").click();
  await page.getByTestId("remote-sheet-tab-remote").click();
}
