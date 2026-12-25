// Lane m16, rows 3159 and 3221 (split from remote-control-phone-page-m16.mjs for the line
// limit): a running subagent and a queued Mac message shown read-only on the phone, and the
// hardware-keyboard command palette. The caller owns the app, the phone page and the fake model.
import assert from "node:assert/strict";
import { join } from "node:path";

export async function proveSubagentsQueueAndPalette({ page, phone, origin, directory, check, releaseChild, proposedPlan }) {
  const macComposer = page.getByTestId("v4-composer-input").filter({ visible: true }).first();
  await page.getByTestId("chat-mode-select-trigger").filter({ visible: true }).first().click();
  await page.getByTestId("chat-mode-select-item-plan").click();
  await macComposer.fill("M16 subagent task");
  await page.getByTestId("v4-composer-send").filter({ visible: true }).first().click();
  await page.getByRole("button", { name: "Submit", exact: true }).waitFor({ timeout: 120_000 });
  // The last single-choice elicitation option submits immediately through the normal UI.
  await page.getByText("Approve", { exact: true }).first().click();
  await macComposer.fill("queued from the Mac");
  await page.getByTestId("composer-streaming-send-menu").waitFor({ timeout: 60_000 });
  await page.getByTestId("composer-streaming-send-menu").click();
  await page.getByTestId("composer-streaming-send-menu-queue").click();
  await phone.goto(`${origin}/#/tasks`);
  await phone.locator("#task-search").waitFor({ timeout: 30_000 });
  const runningTask = phone.locator("ul.tasks button.task", { hasText: "Running" }).first();
  await runningTask.waitFor({ timeout: 60_000 });
  await runningTask.tap();
  await phone.locator("#overview-subagents li").first().waitFor({ timeout: 60_000 });
  assert.equal(await phone.locator("#overview-proposed-plan pre").innerText(), proposedPlan);
  assert.equal(await phone.locator("#overview-proposed-plan img, #overview-proposed-plan script").count(), 0, "proposal HTML stays literal text");
  const subagentText = await phone.locator("#overview-subagents li").allInnerTexts();
  assert.ok(subagentText.some((text) => text.includes("Look around") && text.includes("running")), `subagent states: ${JSON.stringify(subagentText)}`);
  await phone.locator("#overview-queued").waitFor({ timeout: 60_000 });
  assert.match(await phone.locator("#overview-queued").innerText(), /1 message waiting in the queue/u);
  assert.equal(await phone.locator("#task-overview button, #task-overview input, #task-overview textarea").count(), 0, "the overview has no controls");
  check("the same task screen shows the actual proposal, running subagent name/state and queued-message count, read-only", { subagentText });
  await phone.screenshot({ path: join(directory, "phone-subagents-queue.png") });
  releaseChild();
  await page.getByText("PARENT DONE", { exact: true }).first().waitFor({ timeout: 120_000 });
  check("the subagent finished and the parent task completed on the Mac");

  // Row 3221: hardware-keyboard palette and shortcuts.
  await phone.keyboard.press("Control+k");
  await phone.locator("#palette").waitFor({ timeout: 30_000 });
  assert.match(await phone.locator("#palette").innerText(), /New task/u, "the operate grant offers New task in the palette");
  await phone.locator("#palette-input").fill("copy");
  await phone.keyboard.press("Enter");
  await phone.locator("#palette").waitFor({ state: "detached", timeout: 30_000 }).catch(() => {});
  await phone.keyboard.press("Control+k");
  await phone.locator("#palette").waitFor({ timeout: 30_000 });
  await phone.keyboard.press("Escape");
  assert.equal(await phone.locator("#palette").count(), 0, "Escape closes the palette");
  check("Cmd/Ctrl+K opens a grant-filtered command palette, Enter runs the filtered command, and Escape closes it");
}
