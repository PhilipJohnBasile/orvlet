// Real Electron acceptance for ledger row 1686 (specs/editor-agent-hunk-review.md) on the source
// desktop app with a disposable profile and a scripted loopback model: a task's Write of the open
// file shows two inline hunks; Reject restores only that hunk on disk; Undo restores the decision;
// a later agent Edit keeps the unresolved hunk; an outside edit shows the reload choice.
// Run: node scripts/ensure-electron-binary.mjs && pnpm exec tsx tests/fixtures/editor-agent-hunk-review-ui.mjs
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { startScriptedModel } from "../../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";
import { approveOnceIfAsked, launchDesktop, quitDesktop, textOf, waitFor } from "./desktop-acceptance-helpers.mjs";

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
const AGENT = BASE.replace("  return price;\n", "  return Math.round(price * 100) / 100;\n").replace("  return price * (1 + TAX);\n", "  const rounded = net(price);\n  return rounded * (1 + TAX);\n");
const SECOND_REJECTED = BASE.replace("  return price;\n", "  return Math.round(price * 100) / 100;\n");
const lastUserText = (body) => textOf([...(body.messages ?? [])].reverse().find((m) => m.role === "user")?.content);

let workspace = "";
const file = () => join(workspace, "src/prices.ts");
const model = await startScriptedModel((body) => {
  const last = (body.messages ?? []).at(-1) ?? {};
  const user = lastUserText(body);
  if (last.role === "tool") {
    // Write and Edit need a Read of the file first; the Read's result is answered with the edit.
    if (/CMD write/u.test(user) && !JSON.stringify(body.messages).includes("Math.round")) {
      return { toolCall: { id: "c-write", name: "Write", arguments: { file_path: file(), content: AGENT } } };
    }
    if (/CMD header/u.test(user) && !JSON.stringify(body.messages).includes("new_string")) {
      return { toolCall: { id: "c-edit-header", name: "Edit", arguments: { file_path: file(), old_string: "// Prices for the shop.", new_string: "// Prices for the shop (rounded to cents)." } } };
    }
    return { text: "Agent step finished." };
  }
  if (/CMD write/u.test(user)) return { toolCall: { id: "c-read-write", name: "Read", arguments: { file_path: file() } } };
  if (/CMD header/u.test(user)) return { toolCall: { id: "c-read-header", name: "Read", arguments: { file_path: file() } } };
  return { text: "Ready." };
});
const fixture = await createAcpHome(model.port, undefined, { modelProperties: { promptProfile: "full", contextWindow: 16384 } });
workspace = join(fixture.home, "hunk project");
await mkdir(join(workspace, "src"), { recursive: true });
await writeFile(file(), BASE);
await writeFile(
  join(fixture.home, ".orvlet/v2/setting.json"),
  JSON.stringify({
    desktopChromiumHardwareAccelerationEnabled: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: workspace, workspacePurpose: "project" }],
    recentProjects: [workspace],
  }),
);
const report = { row: 1686, directory: fixture.home, steps: [], errors: [], passed: false };
let desktop;
let page;
const shot = (name) => page.screenshot({ path: join(fixture.home, `${name}.png`), fullPage: true }).catch(() => {});
const disk = () => readFile(file(), "utf8");
const hunkCount = () => page.locator(".cm-agentHunk").count();

async function submit(text) {
  const composer = page.getByTestId("v4-composer-input").first();
  await composer.fill(text);
  await composer.press("Escape");
  await page.getByTestId("v4-composer-send").first().click();
}

try {
  console.log(`Agent hunk review acceptance directory: ${fixture.home}`);
  desktop = await launchDesktop(fixture, "Orvlet agent hunk review acceptance");
  page = desktop.page;
  page.on("pageerror", (error) => report.errors.push(error.message));
  await submit("Start a task for this project.");
  await page.getByText("Ready.", { exact: true }).first().waitFor({ timeout: 60_000 });

  const project = page.getByTestId(`workspace-item-${workspace}`);
  await project.hover();
  await project.getByRole("button", { name: "Show files", exact: true }).click();
  await page.getByRole("treeitem").filter({ hasText: "src" }).first().click();
  await page.getByRole("treeitem").filter({ hasText: "prices.ts" }).first().click();
  await page.getByTestId("file-editor-content").waitFor({ timeout: 45_000 });
  await waitFor(async () => (await page.getByTestId("file-editor-content").innerText()).includes("Prices for the shop"), "prices.ts in the editor");

  await submit("CMD write the rounding");
  await waitFor(async () => {
    await approveOnceIfAsked(page);
    return (await disk()) === AGENT;
  }, "the agent's Write on disk", 60_000);
  await waitFor(async () => (await hunkCount()) === 2, "two inline agent hunks", 30_000);
  await page.getByTestId("agent-hunk-count").waitFor();
  report.steps.push({ name: "A real agent Write to the open file shows two inline hunks with Accept and Reject", hunks: await hunkCount(), bar: await page.getByTestId("agent-hunk-count").innerText() });
  await shot("01-two-hunks");

  await page.locator("[data-testid='agent-hunk-reject']").nth(1).click();
  await waitFor(async () => (await disk()) === SECOND_REJECTED, "the rejected hunk restored on disk", 20_000);
  await waitFor(async () => (await hunkCount()) === 1, "one hunk left", 20_000);
  report.steps.push({ name: "Reject restores only that hunk on disk; the other stays pending", diskMatches: (await disk()) === SECOND_REJECTED });
  await shot("02-rejected-one");

  await page.getByTestId("agent-hunk-undo").click();
  await waitFor(async () => (await disk()) === AGENT, "undo writes the agent's version back", 20_000);
  await waitFor(async () => (await hunkCount()) === 2, "both hunks pending again", 20_000);
  report.steps.push({ name: "Undo restores the rejected hunk (disk equals the agent's version, two hunks pending)" });

  await page.locator("[data-testid='agent-hunk-accept']").first().click();
  await waitFor(async () => (await hunkCount()) === 1, "accepted hunk resolved", 20_000);
  assert.equal(await disk(), AGENT, "accept writes nothing");
  report.steps.push({ name: "Accept resolves the first hunk without writing" });

  await submit("CMD header comment");
  await waitFor(async () => {
    await approveOnceIfAsked(page);
    return (await disk()).startsWith("// Prices for the shop (rounded to cents).");
  }, "the agent's second edit on disk", 60_000);
  await waitFor(async () => (await hunkCount()) === 2, "the unresolved hunk stays and the new one joins it", 30_000);
  report.steps.push({ name: "After the next agent turn the unresolved hunk remains and the new change is added", hunks: await hunkCount() });
  await shot("03-next-turn");

  await writeFile(file(), `${await disk()}// edited outside\n`);
  await page.getByTestId("agent-hunk-external").waitFor({ timeout: 30_000 });
  assert.equal(await hunkCount(), 0, "no stale controls");
  report.steps.push({ name: "An outside edit removes the controls and offers Reload from disk or Keep agent version" });
  await shot("04-external");
  await page.getByTestId("agent-hunk-reload").click();
  await waitFor(async () => (await page.getByTestId("file-editor-content").innerText()).includes("edited outside"), "the reloaded text", 20_000);
  await waitFor(async () => (await hunkCount()) >= 2, "the review continues against the reloaded file", 20_000);
  report.steps.push({ name: "Reload from disk continues the review against the file as it is", hunks: await hunkCount() });
  await shot("05-reloaded");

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
  await model.close();
  await delay(100);
  report.limitations = "Source Electron app, scripted loopback model (the agent's tool calls are real; the model's choices are scripted), disposable profile. No real-model, VS Code companion, remote or packaged claim.";
  await writeFile(join(fixture.home, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
}
