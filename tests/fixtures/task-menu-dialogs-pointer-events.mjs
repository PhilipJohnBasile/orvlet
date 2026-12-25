// Audit (real app): every task-menu entry that opens a dialog must leave the window clickable after
// the dialog closes. A Radix dialog opened while a modal dropdown menu is still mounted can restore
// the menu's `pointer-events: none` on the body when it closes. The run opens each entry from the
// task header menu and from the sidebar task context menu, closes the dialog with Escape, and checks
// that the body accepts pointer events again and that the composer can be clicked. Scripted loopback
// model; nothing is saved, shared, scheduled or deleted (every dialog is dismissed).
// Run: ORVLET_FIXTURE_OUTPUT=<dir> pnpm exec tsx tests/fixtures/task-menu-dialogs-pointer-events.mjs
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, quitDesktop } from "./desktop-acceptance-helpers.mjs";

const output = process.env.ORVLET_FIXTURE_OUTPUT;
assert.ok(output, "ORVLET_FIXTURE_OUTPUT is required");
await mkdir(output, { recursive: true });

/** Entries that open a dialog, by where they live in the task menu. */
const ENTRIES = [
  { label: "Share…", path: [] },
  { label: "Turn into skill…", path: ["Advanced"] },
  { label: "Walkthrough…", path: ["Advanced"] },
  { label: "Replay…", path: ["Advanced"] },
  { label: "Export replay…", path: ["Advanced"] },
  { label: "Move to runner…", path: ["Advanced"] },
  { label: "Export…", path: ["Advanced"] },
  { label: "Deliverables…", path: ["Advanced"] },
  { label: "Save as recipe…", path: ["Advanced"] },
  { label: "Report issue", path: ["Advanced"] },
  { label: "Flashcard decks…", path: ["Advanced"] },
  { label: "Learning plans…", path: ["Advanced"] },
  { label: "Show last model request…", path: ["Advanced", "Developer"] },
];

const server = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  const base = { id: "menu-audit", created: 1, model: "fixture-model" };
  if (!body.stream) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ...base, choices: [{ message: { role: "assistant", content: "Menu audit" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    return;
  }
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "Menu audit answer." }, finish_reason: null }] })}\n\n`);
  response.end(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const fixture = await createAcpHome(server.address().port);
await writeFile(
  join(fixture.home, ".orvlet/v2/setting.json"),
  JSON.stringify({
    chromiumHardwareAcceleration: false,
    companionPetEnabled: false,
    computerUseEnabled: false,
    voiceInputEnabled: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
    recentProjects: [fixture.workspace],
  }),
);
const report = {
  passed: false,
  source: JSON.parse(await readFile("packages/desktop/out/metadata/build-meta.json", "utf8")),
  results: [],
  rendererErrors: [],
};
let app, page;
const bodyPointerEvents = () => page.evaluate(() => getComputedStyle(document.body).pointerEvents);
async function settledPointerEvents() {
  const end = Date.now() + 3_000;
  let value = await bodyPointerEvents();
  while (value === "none" && Date.now() < end) {
    await page.waitForTimeout(100);
    value = await bodyPointerEvents();
  }
  return value;
}

async function openEntry(surface, entry, taskId) {
  if (surface === "header") await page.getByTestId("workspace-more-button").click({ timeout: 5_000 });
  else await page.getByTestId(`task-item-${taskId}`).click({ button: "right", timeout: 5_000 });
  for (const submenu of entry.path) {
    // Sub-menus re-render while they load; retry the hover until the trigger is stable.
    const trigger = page.getByRole("menuitem").filter({ hasText: new RegExp(`^${submenu}`, "u") }).last();
    for (let attempt = 1; ; attempt++) {
      try {
        await trigger.hover({ timeout: 3_000 });
        await trigger.press("ArrowRight", { timeout: 3_000 });
        break;
      } catch (error) {
        if (attempt >= 4) throw error;
        await page.waitForTimeout(300);
      }
    }
  }
  const item = page.getByRole("menuitem", { name: entry.label, exact: true });
  if (!(await item.isVisible({ timeout: 2_000 }).catch(() => false))) return "absent";
  await item.click({ timeout: 5_000 });
  const dialog = page.locator('[role="dialog"], [role="alertdialog"]').last();
  return (await dialog.waitFor({ timeout: 5_000 }).then(() => true, () => false)) ? "dialog" : "no-dialog";
}

try {
  ({ app, page } = await launchDesktop(fixture, "Task menu dialog audit", { backgroundAcceptance: true }));
  page.on("pageerror", (error) => report.rendererErrors.push(String(error)));
  await page.getByTestId(`workspace-item-${fixture.workspace}`).click();
  await page.getByTestId("v4-composer-input").fill("Menu audit task.");
  await page.getByTestId("v4-composer-send").click();
  await page.getByText("Menu audit answer.", { exact: false }).first().waitFor({ timeout: 60_000 });
  const taskId = await page.locator("[data-session-id]").filter({ has: page.getByTestId("v4-composer-input") }).getAttribute("data-session-id");
  if (process.env.ORVLET_MENU_AUDIT_DUMP === "1") {
    const names = async () => page.getByRole("menuitem").evaluateAll((nodes) => nodes.map((node) => `${node.textContent?.trim()} | ${node.getAttribute("aria-label") ?? ""} | ${node.getAttribute("aria-haspopup") ?? ""}`));
    await page.getByTestId("workspace-more-button").click();
    report.headerItems = await names();
    for (const submenu of ["Advanced", "Developer"]) {
      const trigger = page.getByRole("menuitem").filter({ hasText: submenu }).first();
      await trigger.hover();
      await trigger.press("ArrowRight");
      await page.waitForTimeout(300);
      report[`header${submenu}`] = await names();
      await page.keyboard.press("ArrowLeft");
    }
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await page.getByTestId(`task-item-${taskId}`).click({ button: "right" });
    report.contextItems = await names();
    await page.keyboard.press("Escape");
    report.passed = true;
    throw Object.assign(new Error("dump only"), { dump: true });
  }
  for (const surface of ["header", "context"]) {
    for (const entry of ENTRIES) {
      const result = { surface, label: entry.label };
      try {
        result.opened = await openEntry(surface, entry, taskId);
      } catch (error) {
        result.opened = "error";
        result.error = String(error).slice(0, 200);
      }
      for (let index = 0; index < 4; index++) {
        if (!(await page.locator('[role="dialog"], [role="alertdialog"], [role="menu"]').count())) break;
        await page.keyboard.press("Escape");
        await page.waitForTimeout(150);
      }
      result.bodyPointerEvents = await settledPointerEvents();
      result.composerClickable = await page
        .getByTestId("v4-composer-input")
        .click({ timeout: 3_000, trial: true })
        .then(() => true, () => false);
      report.results.push(result);
      // An entry that navigates (instead of opening a dialog) leaves the task; go back to it.
      if (!(await page.getByTestId("workspace-more-button").isVisible().catch(() => false))) {
        for (let attempt = 0; attempt < 5 && !(await page.getByTestId("workspace-more-button").isVisible().catch(() => false)); attempt++) {
          await page.getByTestId(`task-item-${taskId}`).click({ timeout: 3_000 }).catch(() => {});
          await page.waitForTimeout(800);
        }
      }
      if (result.bodyPointerEvents === "none") {
        // Unblock the window so the audit can continue; the failure is already recorded.
        await page.evaluate(() => {
          document.body.style.pointerEvents = "";
        });
      }
    }
  }
  const opened = report.results.filter((entry) => entry.opened === "dialog");
  const stuck = report.results.filter((entry) => entry.bodyPointerEvents === "none" || !entry.composerClickable);
  report.summary = { audited: report.results.length, dialogs: opened.length, stuck: stuck.map((entry) => `${entry.surface}: ${entry.label}`) };
  assert.ok(opened.length >= 16, "most entries opened a dialog on both surfaces");
  assert.deepEqual(report.summary.stuck, [], "every dialog leaves the window clickable");
  assert.deepEqual(report.rendererErrors, []);
  report.passed = true;
} catch (error) {
  if (error?.dump) {
    report.error = undefined;
  } else {
    report.error = String(error);
    if (page) await page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
    throw error;
  }
} finally {
  if (app) await quitDesktop(app).catch(() => {});
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report.summary ?? report.error));
}
