// Real Electron acceptance for specs/citation-check.md (row 1201): the production desktop route
// renderer card -> Local Host IOrvletAgentService.checkCitations -> agent runtime
// session/checkCitations, on the source app with a scripted loopback model and a disposable profile.
// Run through scripts/verify-citation-check.mjs.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { startScriptedModel } from "../../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";
import { launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

const ANSWER = [
  "The total is summed in src/cart.ts:2 and formatted at src/receipt.ts:4-5.",
  "",
  "src/receipt.ts:4",
  "```ts",
  "  const amount = total(items);",
  "```",
  "",
  "The logger lives in src/logger.ts:3 and the entry point ends at src/main.ts:40.",
].join("\n");
// Knowledge-index evidence: a global source outside the project, indexed by the Local Host's
// knowledge service; the task's KnowledgeSearch result is the provenance the citation is checked against.
let kbPath = "";
const KB_TEXT = "Marmalade engines use three stages.\nThe Marmalade propellant is kept cold.\n";
const lastRole = (body) => (body.messages ?? []).at(-1)?.role;
const model = await startScriptedModel((body) =>
  lastRole(body) === "tool"
    ? { text: `${ANSWER}\n\nThe propulsion notes are indexed at:\n\n${kbPath}, lines 1–2\n` }
    : { toolCall: { name: "KnowledgeSearch", arguments: { query: "Marmalade propellant" } } },
);
const fixture = await createAcpHome(model.port, undefined, { modelProperties: { promptProfile: "full" } });
// Shared machine: never bind the fixed development remote-debugging port.
fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
kbPath = join(fixture.home, "kb", "propulsion.md");
await mkdir(join(fixture.home, "kb"), { recursive: true });
await writeFile(kbPath, KB_TEXT);
await mkdir(join(fixture.home, ".orvlet/v2/knowledge"), { recursive: true });
await writeFile(join(fixture.home, ".orvlet/v2/knowledge/collections-v1.json"), JSON.stringify({
  // No embeddings are authorized, so the endpoint is never called; the index is keyword-only.
  schemaVersion: 1, embedding: { baseUrl: `http://127.0.0.1:${model.port}/v1`, model: "fixture-encoder" }, collections: [],
}));
const workspace = join(fixture.home, "citation project");
await mkdir(join(workspace, "src"), { recursive: true });
await writeFile(join(workspace, "src/cart.ts"), "export function total(items) {\n  return items.reduce((sum, item) => sum + item.price, 0);\n}\n");
const receipt = "import { total } from './cart';\n\nexport function receipt(items) {\n  const amount = total(items);\n  return `Total: ${amount}`;\n}\n";
await writeFile(join(workspace, "src/receipt.ts"), receipt);
await writeFile(join(workspace, "src/main.ts"), "import { receipt } from './receipt';\nconsole.log(receipt([]));\n");
await writeFile(
  join(fixture.home, ".orvlet/v2/setting.json"),
  JSON.stringify({
    desktopChromiumHardwareAccelerationEnabled: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: workspace, workspacePurpose: "project" }],
    recentProjects: [workspace],
  }),
);
const report = { directory: fixture.home, checks: [], errors: [], passed: false };
let desktop;
let page;
const check = (name, extra = {}) => {
  report.checks.push({ name, ...extra });
  console.log(`ok - ${name}`);
};
async function launch() {
  desktop = await launchDesktop(fixture, "Orvlet citation acceptance");
  page = desktop.page;
  page.on("pageerror", (error) => report.errors.push(error.message));
}
async function badges() {
  const card = page.getByTestId("citation-check-card").last();
  if (!(await card.getByTestId("citation-check-item").count())) await card.locator("button[aria-expanded]").first().click();
  await card.getByTestId("citation-check-item").first().waitFor();
  return card.getByTestId("citation-check-item").evaluateAll((items) =>
    items.map((item) => ({
      status: item.querySelector("[data-status]")?.getAttribute("data-status"),
      label: item.querySelector("[data-status]")?.textContent?.trim(),
      location: item.querySelector("code")?.textContent?.trim(),
      detail: item.querySelector("p")?.textContent?.trim(),
    })),
  );
}

try {
  console.log(`Citation acceptance directory: ${fixture.home}`);
  await launch();
  // Create a knowledge collection through Settings and index the source.
  await page.getByTestId("task-settings-button").click();
  await page.getByRole("button", { name: "Knowledge", exact: true }).click();
  await page.getByLabel("New collection name", { exact: true }).fill("Propulsion");
  await page.getByRole("button", { name: "New collection", exact: true }).click();
  await page.getByLabel("Add a path to Propulsion", { exact: true }).fill(kbPath);
  const kbCard = page.getByRole("region", { name: "Knowledge collection Propulsion", exact: true });
  await kbCard.getByRole("button", { name: "Add path to Propulsion", exact: true }).click();
  const knowledgeDir = join(fixture.home, ".orvlet/v2/knowledge");
  const collectionId = await waitFor(async () => {
    const config = JSON.parse(await readFile(join(knowledgeDir, "collections-v1.json"), "utf8"));
    return config.collections.find((item) => item.name === "Propulsion")?.id ?? false;
  }, "collection saved");
  await waitFor(async () => (await readFile(join(knowledgeDir, "indexes", `${collectionId}.json`), "utf8").catch(() => "")).includes("Marmalade"), "source indexed", 30_000);
  check("A knowledge collection is created and indexed through Settings", { collectionId });
  await page.getByText("Back to workspace", { exact: true }).click();
  const composer = page.getByTestId("v4-composer-input");
  await composer.fill("Where is the receipt total computed?");
  await composer.press("Escape");
  await page.getByTestId("v4-composer-send").click();
  const summary = page.getByTestId("citation-check-summary").last();
  await waitFor(async () => /verified/u.test(await summary.innerText().catch(() => "")), "automatic reference check", 45_000);
  const first = await summary.innerText();
  assert.match(first, /4 verified/u);
  assert.match(first, /1 changed/u);
  assert.match(first, /1 not found/u);
  const items = await badges();
  const byLocation = Object.fromEntries(items.map((item) => [item.location, item]));
  assert.equal(items.find((item) => item.location?.startsWith("src/logger.ts"))?.status, "not-found");
  assert.equal(items.find((item) => item.location?.startsWith("src/main.ts"))?.status, "changed");
  assert.ok(items.every((item) => ["Verified", "Changed", "Not found"].includes(item.label)), "text badges, not color alone");
  await page.screenshot({ path: join(fixture.home, "references-initial.png"), fullPage: true });
  const knowledgeItem = items.find((item) => item.location?.includes("propulsion.md"));
  assert.equal(knowledgeItem?.status, "verified", JSON.stringify(items));
  assert.ok(model.turnRequests.some((body) => JSON.stringify(body.messages ?? []).includes("Marmalade")), "KnowledgeSearch returned the indexed passage to the model");
  check("The finished turn's References card checks through the Host and runtime: verified, changed and not found, including a KnowledgeSearch citation", { summary: first, items: byLocation });

  // Open the indexed passage of the knowledge citation.
  const kbItem = page.getByTestId("citation-check-card").last().getByTestId("citation-check-item").filter({ hasText: "propulsion.md" }).first();
  await kbItem.getByTestId("citation-check-open-knowledge").click();
  const highlight = page.getByTestId("citation-passage-highlight").first();
  await highlight.waitFor({ timeout: 30_000 });
  const highlighted = await highlight.innerText();
  assert.match(highlighted, /Marmalade engines use three stages/u);
  await page.screenshot({ path: join(fixture.home, "knowledge-passage.png"), fullPage: true });
  check("Open indexed passage shows the indexed chunk with the cited lines highlighted", { highlighted });

  // Open a verified citation in the file editor.
  const card = page.getByTestId("citation-check-card").last();
  const receiptItem = card.getByTestId("citation-check-item").filter({ hasText: "src/receipt.ts" }).first();
  await receiptItem.getByTestId("citation-check-open").click();
  // The file opens in the side pane's file view; only the opened file shows the return line.
  assert.equal(await page.getByText("receipt.ts", { exact: true }).count(), 0, "no file view before Open");
  await waitFor(async () => (await page.getByText("receipt.ts", { exact: true }).count()) > 0, "cited file open", 30_000);
  // Playwright text selectors pierce the viewer's open shadow roots.
  await waitFor(async () => (await page.locator("text=/Total: \\$\\{amount\\}/").count()) > 0, "cited file content visible", 30_000);
  const fileViewShowsContent = true;
  await page.screenshot({ path: join(fixture.home, "citation-opened-file.png"), fullPage: true });
  assert.ok(fileViewShowsContent, "the side pane shows the cited file's content");
  check("Open opens the cited file in the side pane's file view, showing its content", { fileViewShowsContent });

  // Change the file on disk; Refresh reports the quote as moved.
  await writeFile(join(workspace, "src/receipt.ts"), `${"// header\n".repeat(6)}${receipt}`);
  await card.getByTestId("citation-check-refresh").click();
  await waitFor(async () => /changed/u.test(await summary.innerText()) && !/4 verified/u.test(await summary.innerText()), "refreshed result", 30_000);
  const refreshed = await badges();
  const moved = refreshed.find((item) => item.detail?.includes("now at line"));
  assert.ok(moved, `a moved quote is reported: ${JSON.stringify(refreshed)}`);
  check("After an on-disk change, Refresh reports the quote's new line", { summary: await summary.innerText(), moved });

  // Relaunch: the stored assistant message is checked again from persisted state.
  assert.equal(await quitDesktop(desktop.app), 0);
  await launch();
  const task = page.locator("[data-task-item-key]").first();
  await task.click();
  await page.getByTestId("citation-check-card").last().waitFor({ timeout: 45_000 });
  const reloaded = await badges();
  assert.ok(reloaded.length >= 6, `reloaded items ${JSON.stringify(reloaded)}`);
  // Every item's status is rechecked against the on-disk state (receipt.ts was edited, so its quote moved).
  const statusOf = (needle) => reloaded.filter((item) => item.location?.includes(needle)).map((item) => item.status);
  assert.deepEqual(statusOf("src/logger.ts"), ["not-found"], JSON.stringify(reloaded));
  assert.deepEqual(statusOf("src/main.ts"), ["changed"], JSON.stringify(reloaded));
  assert.ok(statusOf("src/cart.ts").every((status) => status === "verified"), JSON.stringify(reloaded));
  assert.ok(reloaded.some((item) => item.detail?.includes("now at line")), "the moved quote is still reported after restart");
  assert.equal(reloaded.find((item) => item.location?.includes("propulsion.md"))?.status, "verified", "knowledge provenance survives restart");
  check("After an app restart the stored answer is rechecked through the new Host", { count: reloaded.length });
  assert.deepEqual(report.errors, [], "no renderer page errors");
  report.passed = true;
} catch (error) {
  report.errors.push(error.stack ?? String(error));
  await page?.screenshot({ path: join(fixture.home, "failure.png"), fullPage: true }).catch(() => {});
  process.exitCode = 1;
} finally {
  if (desktop) await quitDesktop(desktop.app).catch(() => {});
  try {
    process.kill(-desktop?.app.process().pid, "SIGKILL");
  } catch {}
  await model.close();
  report.limitations =
    "Source Electron app, local workspace, keyword-only knowledge index (no embeddings), scripted loopback model, disposable profile. Remote transport is covered by citation-check-remote-ui.mjs; no packaged build is claimed.";
  await writeFile(join(fixture.home, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
}
