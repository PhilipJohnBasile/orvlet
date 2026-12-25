// Real-model Electron acceptance for ledger row 1686 (specs/editor-agent-hunk-review.md): the source
// desktop app on a disposable profile, with a real local model (Ollama on 127.0.0.1, through a
// loopback recording proxy) making the agent's edits. A real agent turn edits the file open in the
// editor: its hunks show inline with Accept/Reject, Reject reverts only that hunk on disk, Undo
// restores the decision, a later real agent edit keeps the unresolved hunk, and an outside write
// offers Reload from disk / Keep agent version.
// Run: node scripts/ensure-electron-binary.mjs && ORVLET_REAL_MODEL_ENDPOINT=http://127.0.0.1:11434/v1 \
//   ORVLET_REAL_MODEL_ID=orvlet-test-qwen30b pnpm exec tsx tests/fixtures/editor-agent-hunk-review-real-model.mjs
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createRealModelHome, startRecordingProxy, summarize } from "../support/realLocalModel.ts";
import { approveOnceIfAsked, launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

const MODEL = process.env.ORVLET_REAL_MODEL_ID ?? "orvlet-b-genui-qwen30b-64k:latest";
const OUT_DIR = process.env.ORVLET_FIXTURE_OUTPUT;
assert.ok(process.env.ORVLET_REAL_MODEL_ENDPOINT, "set ORVLET_REAL_MODEL_ENDPOINT to a loopback OpenAI-compatible server");
const BASE = [
  "// Prices for the shop.",
  "export const TAX = 0.2;",
  "",
  "export function net(price) {",
  "  return price;",
  "}",
  "",
  "export function gross(price) {",
  "  return price * (1 + TAX);",
  "}",
  "",
].join("\n");
const FIRST_TASK = [
  "Call the Read tool on `src/prices.js`, then call the Edit tool on `src/prices.js` to make these two changes:",
  "1. In net(), replace `return price;` with `return Math.round(price * 100) / 100;`.",
  "2. In gross(), replace `return price * (1 + TAX);` with two lines: `const rounded = net(price);` and `return rounded * (1 + TAX);`.",
  "Do not write any explanation before calling the tools. Call Read and Edit now.",
].join("\n");
const SECOND_TASK = "Call the Read tool on `src/prices.js` if needed, then call the Edit tool on `src/prices.js` to change only the first line to `// Prices for the shop (rounded to cents).`. Do not write any explanation before calling the tool.";

const proxy = await startRecordingProxy();
const fixture = await createRealModelHome(proxy.port, {
  modelIds: [MODEL],
  properties: { [MODEL]: { promptProfile: "compact", contextWindow: 65_536 } },
  prefix: "orvlet-hunks-real-",
});
const workspace = join(fixture.home, "hunk project");
const file = join(workspace, "src/prices.js");
await mkdir(join(workspace, "src"), { recursive: true });
await writeFile(file, BASE);
await writeFile(
  join(fixture.home, ".orvlet/v2/setting.json"),
  JSON.stringify({
    desktopChromiumHardwareAccelerationEnabled: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: workspace, workspacePurpose: "project" }],
    recentProjects: [workspace],
  }),
);
const report = { row: 1686, model: MODEL, endpoint: "Ollama OpenAI-compatible API on 127.0.0.1 (loopback recording proxy)", directory: fixture.home, steps: [], errors: [], approvals: 0, passed: false };
let desktop;
let page;
const shot = (name) => page.screenshot({ path: join(fixture.home, `${name}.png`), fullPage: true }).catch(() => {});
const disk = () => readFile(file, "utf8");
const hunkCount = () => page.locator(".cm-agentHunk").count();
/** Allows once only a request about prices.js (the asked-for edit); anything else is denied. */
const approve = async () => {
  const panel = page.getByTestId("permission-panel");
  if (!(await panel.count())) return;
  const text = await panel.first().innerText().catch(() => "");
  if (text.includes("prices.js")) {
    if (await approveOnceIfAsked(page)) report.approvals += 1;
    return;
  }
  report.deniedRequests = [...(report.deniedRequests ?? []), text.slice(0, 600)];
  const deny = panel.first().locator('[data-permission-option-kind="rejectOnce"]');
  await deny.first().focus();
  await deny.first().press("Enter");
};

async function submit(text) {
  await waitFor(async () => {
    await approve();
    return await page.getByTestId("v4-composer-input").first().isVisible().catch(() => false);
  }, "composer visible before submit", 60_000);
  const composer = page.getByTestId("v4-composer-input").first();
  await composer.fill(text);
  await composer.press("Escape");
  await page.getByTestId("v4-composer-send").first().click();
}

/** Waits for the turn's agent tool calls to land on disk and the turn to go idle. */
async function waitForTurn(label, done, promptText) {
  let idleTicks = 0;
  let nudges = 0;
  await waitFor(async () => {
    await approve();
    if (done(await disk())) return true;
    const stopVisible = await page.getByTestId("v4-stop").first().isVisible().catch(() => false);
    const panelCount = await page.getByTestId("permission-panel").count().catch(() => 0);
    if (!stopVisible && panelCount === 0) {
      idleTicks += 1;
      if (idleTicks >= 6 && nudges < 3) {
        idleTicks = 0;
        nudges += 1;
        await submit(promptText);
      }
    } else {
      idleTicks = 0;
    }
    return false;
  }, label, 600_000);
  // Let the turn finish (the reply after the edit) and ensure no permission panel is open.
  await waitFor(async () => {
    await approve();
    const stopVisible = await page.getByTestId("v4-stop").first().isVisible().catch(() => false);
    const panelCount = await page.getByTestId("permission-panel").count().catch(() => 0);
    const composerVisible = await page.getByTestId("v4-composer-input").first().isVisible().catch(() => false);
    return !stopVisible && panelCount === 0 && composerVisible;
  }, `${label}: turn finished`, 600_000).catch(() => {});
}

try {
  console.log(`Agent hunk review real-model acceptance directory: ${fixture.home}`);
  desktop = await launchDesktop(fixture, "Orvlet agent hunk review real model");
  page = desktop.page;
  page.on("pageerror", (error) => report.errors.push(error.message));

  const project = page.getByTestId(`workspace-item-${workspace}`);
  await project.hover();
  await project.getByRole("button", { name: "Show files", exact: true }).click();
  await page.getByRole("treeitem").filter({ hasText: "src" }).first().click();
  await page.getByRole("treeitem").filter({ hasText: "prices.js" }).first().click();
  await page.getByTestId("file-editor-content").waitFor({ timeout: 45_000 });
  await waitFor(async () => (await page.getByTestId("file-editor-content").innerText()).includes("Prices for the shop"), "prices.js in the editor");

  await submit(FIRST_TASK);
  // The real model's own wording may differ; the turn counts once net() changed on disk.
  await waitForTurn("the real model's edit on disk", (text) => text.includes("Math.round(price * 100) / 100"), FIRST_TASK);
  const agentText = await disk();
  report.agentText = agentText;
  await waitFor(async () => (await hunkCount()) >= 1, "inline agent hunks", 60_000);
  await page.getByTestId("agent-hunk-count").waitFor();
  const firstHunks = await hunkCount();
  report.steps.push({ name: "A real agent turn edited the open file; its hunks show inline with Accept and Reject", hunks: firstHunks, bar: await page.getByTestId("agent-hunk-count").innerText() });
  await shot("01-real-hunks");

  // Reject the last hunk: disk changes, and with two or more hunks the others stay applied.
  await page.locator("[data-testid='agent-hunk-reject']").nth(firstHunks - 1).click();
  await waitFor(async () => {
    const text = await disk();
    return text !== agentText && (firstHunks === 1 ? text === BASE : text !== BASE);
  }, "only the rejected hunk reverted on disk", 30_000);
  await waitFor(async () => (await hunkCount()) === firstHunks - 1, "one hunk fewer", 20_000);
  report.steps.push({ name: "Reject reverted only that hunk on disk; the other change stays pending", afterReject: await disk() });
  await shot("02-rejected-one");

  await page.getByTestId("agent-hunk-undo").click();
  await waitFor(async () => (await disk()) === agentText, "undo writes the agent's version back", 20_000);
  await waitFor(async () => (await hunkCount()) === firstHunks, "all hunks pending again", 20_000);
  report.steps.push({ name: "Undo restored the rejected hunk (disk equals the real agent's version)" });

  if (firstHunks >= 2) {
    await page.locator("[data-testid='agent-hunk-accept']").first().click();
    await waitFor(async () => (await hunkCount()) === firstHunks - 1, "accepted hunk resolved", 20_000);
    assert.equal(await disk(), agentText, "accept writes nothing");
    report.steps.push({ name: "Accept resolved the first hunk without writing" });
  }
  const unresolvedBefore = await hunkCount();

  await submit(SECOND_TASK);
  await waitForTurn("the real model's second edit on disk", (text) => text.startsWith("// Prices for the shop (rounded to cents)."), SECOND_TASK);
  await waitFor(async () => (await hunkCount()) >= unresolvedBefore + 1, "the unresolved hunks stay and the new one joins them", 60_000);
  report.steps.push({ name: "After the next real agent turn the unresolved hunk remains and the new change is added", hunks: await hunkCount(), disk: await disk() });
  await shot("03-next-turn");

  await writeFile(file, `${await disk()}// edited outside\n`);
  await page.getByTestId("agent-hunk-external").waitFor({ timeout: 30_000 });
  assert.equal(await hunkCount(), 0, "no stale controls");
  report.steps.push({ name: "An outside edit removed the controls and offered Reload from disk or Keep agent version" });
  await shot("04-external");
  await page.getByTestId("agent-hunk-reload").click();
  await waitFor(async () => (await page.getByTestId("file-editor-content").innerText()).includes("edited outside"), "the reloaded text", 20_000);
  report.steps.push({ name: "Reload from disk shows the file as it is", hunks: await hunkCount() });
  await shot("05-reloaded");

  assert.ok(report.approvals >= 1, "the real agent's edits went through the normal tool approval");
  assert.deepEqual(report.errors, [], "no renderer page errors");
  report.passed = true;
} catch (error) {
  report.errors.push(error.stack ?? String(error));
  await shot("failure");
  process.exitCode = 1;
} finally {
  if (desktop) await quitDesktop(desktop.app).catch(() => {});
  try {
    process.kill(-desktop?.app.process().pid, "SIGKILL");
  } catch {}
  report.modelExchanges = proxy.exchanges.map(summarize);
  await proxy.close();
  await delay(100);
  report.limitations = "Source Electron app on a disposable profile with a real local model (Ollama, loopback). No VS Code companion, remote or packaged claim.";
  await writeFile(join(fixture.home, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
  if (OUT_DIR) {
    await mkdir(OUT_DIR, { recursive: true });
    await writeFile(join(OUT_DIR, "real-model-receipt.json"), JSON.stringify({ ...report, directory: "<tmp>/orvlet-hunks-real" }, null, 2) + "\n");
  }
  console.log(JSON.stringify({ ...report, modelExchanges: report.modelExchanges.length }, null, 2));
}
