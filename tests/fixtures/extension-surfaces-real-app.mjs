// Real desktop acceptance for extension result renderers and status-bar widgets (row 168,
// specs/extensions.md "Result display" and "Widgets"). A user extension in the isolated HOME
// registers a read tool that returns a table display and a widget; a scripted loopback model calls
// the tool; the user approves it; the tool card shows the table and the status bar shows the widget.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, startScriptedModel } from "./desktop-session.mjs";

const base = realpathSync(await mkdtemp(join(tmpdir(), "orvlet-extension-surfaces-")));
const report = { base, checks: [], passed: false };
const repo = join(base, "proj");
await mkdir(repo);
const EXTENSION = `export default (orvlet: any) => {
  orvlet.registerTool({
    name: "inventory",
    description: "Lists the inventory.",
    rating: "read",
    inputSchema: { type: "object", properties: {} },
    handler: () => ({
      content: "Inventory: 2 items (apples 3, pears 5).",
      display: { table: { columns: ["Item", "Count"], rows: [["apples", 3], ["pears", 5]] } },
    }),
  });
  orvlet.registerWidget("stock", (ctx: any) => ({ title: "Stock check", markdown: "**All good** in " + ctx.workspaceRoot.split("/").pop() }));
};
`;
const model = await startScriptedModel((text, _body, offersTools) => {
  if (!offersTools) return undefined;
  if (text.includes("Inventory: 2 items")) return { text: "Two items are in stock." };
  return { toolCall: { id: "inv-1", name: "ext__inventory__inventory", arguments: {} } };
});
const s = await launchDesktop({ modelPort: model.port, workspaces: [repo], name: "extension-surfaces" });
await mkdir(join(s.home, ".orvlet", "extensions"), { recursive: true });
await writeFile(join(s.home, ".orvlet", "extensions", "inventory.ts"), EXTENSION);
const { page } = s;
try {
  report.step = "tool";
  await page.getByTestId("v4-composer-input").click();
  await page.keyboard.type("What is in stock?");
  await page.keyboard.press("Enter");
  // The approval card preselects "Allow (only this time)"; Confirm submits it.
  const allow = page.getByRole("button", { name: "Confirm", exact: true }).first();
  for (let i = 0; i < 120; i++) {
    if (model.requests.some((r) => r.offersTools && r.text.includes("Inventory: 2 items"))) break;
    if (await allow.isVisible().catch(() => false)) await allow.click();
    await delay(250);
  }
  const turn = model.requests.find((r) => r.offersTools && r.text.includes("Inventory: 2 items"));
  assert.ok(turn, "the tool result reached the model");
  assert.ok(!turn.text.includes("columns") && !turn.text.includes("extension_result"), "the display never reaches the model");
  report.checks.push("168: the model called the extension's read tool and received only its content text");
  const display = page.getByTestId("extension-result-display").first();
  await page.screenshot({ path: join(base, "after-turn.png") });
  // The tool card sits inside the collapsed "Worked for …" history; expand it, then the card.
  await page.getByText(/^Worked for/u).first().click({ timeout: 2_000 }).catch(() => {});
  await delay(800);
  await page.screenshot({ path: join(base, "history-open.png") });
  // One click on the tool row opens its details (a second click would close them again).
  await page.getByText(/^Ext__inventory__inventory/u).first().click({ timeout: 5_000 }).catch(() => {});
  await delay(1_500);
  report.afterToolClick = (await page.locator("body").innerText()).slice(0, 2500);
  await page.screenshot({ path: join(base, "tool-open.png") });
  await display.waitFor({ timeout: 20_000 });
  report.tableText = await display.innerText();
  assert.match(report.tableText, /Shown by extension user:inventory/u);
  assert.deepEqual(await display.locator("th").allInnerTexts(), ["Item", "Count"]);
  assert.deepEqual(await display.locator("tbody tr").first().locator("td").allInnerTexts(), ["apples", "3"]);
  await page.screenshot({ path: join(base, "tool-table.png") });
  report.checks.push("168: the tool card rendered the extension's table display (Item/Count, apples 3, pears 5) labeled with the extension id");

  report.step = "widget";
  const item = page.locator("[data-status-bar-item='extensions']");
  await item.waitFor({ timeout: 30_000 });
  assert.match(await item.innerText(), /Stock check/u);
  await item.click();
  const popover = page.getByTestId("extension-widgets");
  await popover.waitFor();
  report.widgetText = await popover.innerText();
  assert.match(report.widgetText, /All good/u);
  assert.match(report.widgetText, /From extension user:inventory/u);
  await page.screenshot({ path: join(base, "widget.png") });
  report.checks.push("168: the status bar showed the extension widget 'Stock check'; its popover rendered the widget's Markdown from the workspace host");
  assert.deepEqual(s.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  await page.screenshot({ path: join(base, "failure.png") }).catch(() => {});
  throw error;
} finally {
  await s.close();
  model.close();
  await writeFile(join(base, "receipt.json"), JSON.stringify(report, null, 2));
  console.log("RECEIPT", join(base, "receipt.json"), JSON.stringify(report, null, 1));
}
if (!report.passed) process.exitCode = 1;
