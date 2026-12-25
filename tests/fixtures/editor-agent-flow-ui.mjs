// Real Electron acceptance for two editor rows on the source desktop app, disposable profile:
// - specs/ghost-caret-indicators.md (row 1170): a running task's Read and Write of the open file
//   draw a ghost caret and label in the file editor, and they clear when the task finishes.
// - specs/editor-edit-flow.md and editor-edit-flow-external-file-changes-v153.md (row 1245): a
//   manual save and an agent write to the open file are tracked, Suggest next steps asks the model,
//   the steps render and Continue with agent sends the change to the task.
// Default: scripted loopback model. With ORVLET_ACCEPT_REAL_MODEL_PORT set (an OpenAI-compatible
// llama-server on 127.0.0.1), only the edit-flow synthesis runs, against that real model.
// Run through scripts/verify-editor-agent-flow.mjs.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { startScriptedModel } from "../../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";
import { approveOnceIfAsked, launchDesktop, quitDesktop, textOf, waitFor } from "./desktop-acceptance-helpers.mjs";

const realPort = process.env.ORVLET_ACCEPT_REAL_MODEL_PORT ? Number(process.env.ORVLET_ACCEPT_REAL_MODEL_PORT) : null;
assert.ok(realPort === null || (realPort > 0 && realPort !== 11434), "real model port must be a loopback llama-server");

const A = "export function total(items) {\n  return items.reduce((sum, item) => sum + item.price, 0);\n}\n";
const B = [
  "import { total } from './cart';",
  "",
  "export function receipt(items) {",
  "  const amount = total(items);",
  "  return `Total: ${amount}`;",
  "}",
  "",
].join("\n");
const C = "import { receipt } from './receipt';\n\nconsole.log(receipt([]));\n";
const B_AGENT = B.replace("const amount = total(items);", "const amount = total(items, { currency: 'EUR' });");
// The agent's edit to a file that is not open in the editor (specs/editor-edit-flow-agent-edits.md).
const C_AGENT = C.replace("receipt([])", "receipt([], 'EUR')");
const SYNTHESIS = JSON.stringify({
  intent: "Add a currency option to cart totals and pass it through the receipt.",
  steps: [
    { title: "Format the amount with the currency in receipt", path: "src/receipt.ts" },
    { title: "Update the log call in main to pass a currency", path: "src/main.ts" },
  ],
});
const lastUserText = (body) => textOf([...(body.messages ?? [])].reverse().find((m) => m.role === "user")?.content);

let workspace = "";
const synthesisRequests = [];
const model = realPort
  ? null
  : await startScriptedModel(
      (body) => {
        const last = (body.messages ?? []).at(-1) ?? {};
        const user = lastUserText(body);
        if (last.role === "tool") {
          if (/CMD edit main/u.test(user) && !JSON.stringify(body.messages).includes("new_string")) {
            // The Edit tool requires a Read of the file first; this answers the Read's result.
            return { toolCall: { id: "c-edit-main", name: "Edit", arguments: { file_path: join(workspace, "src/main.ts"), old_string: "receipt([])", new_string: "receipt([], 'EUR')" } } };
          }
          if (/CMD read/u.test(user)) {
            const text = "I looked at the receipt formatting for a while.";
            return { text, streamDelaysMs: Array.from(text, () => 180) };
          }
          return { text: "Agent step finished." };
        }
        if (/CMD read/u.test(user)) {
          return { toolCall: { name: "Read", arguments: { file_path: join(workspace, "src/receipt.ts"), offset: 3, limit: 3 } } };
        }
        if (/CMD edit main/u.test(user)) {
          return { toolCall: { id: "c-read-main", name: "Read", arguments: { file_path: join(workspace, "src/main.ts") } } };
        }
        if (/CMD write/u.test(user)) {
          return { toolCall: { name: "Write", arguments: { file_path: join(workspace, "src/receipt.ts"), content: B_AGENT } } };
        }
        if (/Continue the change I started by hand/u.test(user)) return { text: "Continuing your change." };
        return { text: "Ready." };
      },
      {
        sideResponder: (body) => {
          const text = JSON.stringify(body.messages ?? []);
          if (/intent/u.test(text) && /steps/u.test(text)) {
            synthesisRequests.push(text);
            return { text: SYNTHESIS };
          }
          return { text: "Fixture title" };
        },
      },
    );
// The real model gets no pinned properties: Settings → Fetch models configures it from the server,
// as a user would (context window, reasoning levels).
const fixture = await createAcpHome(realPort ?? model.port, undefined, realPort ? {} : { modelProperties: { promptProfile: "full", contextWindow: 16384 } });
// With a real model the provider already lists `fixture-model` (default reasoning level only), so
// Fetch models must refresh an added model: its window and its reasoning levels.
workspace = join(fixture.home, "editor project");
await mkdir(join(workspace, "src"), { recursive: true });
await writeFile(join(workspace, "src/cart.ts"), A);
await writeFile(join(workspace, "src/receipt.ts"), B);
await writeFile(join(workspace, "src/main.ts"), C);
await writeFile(
  join(fixture.home, ".orvlet/v2/setting.json"),
  JSON.stringify({
    desktopChromiumHardwareAccelerationEnabled: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: workspace, workspacePurpose: "project" }],
    recentProjects: [workspace],
  }),
);
const report = { directory: fixture.home, realModel: Boolean(realPort), row1170: [], row1245: [], errors: [], passed: false };
let desktop;
let page;
const shot = (name) => page.screenshot({ path: join(fixture.home, `${name}.png`), fullPage: true }).catch(() => {});

async function submit(text) {
  const composer = page.getByTestId("v4-composer-input").first();
  await composer.fill(text);
  await composer.press("Escape");
  await page.getByTestId("v4-composer-send").first().click();
}
async function openFile(name) {
  const project = page.getByTestId(`workspace-item-${workspace}`);
  if (!(await page.getByRole("treeitem").filter({ hasText: name }).count())) {
    await project.hover();
    await project.getByRole("button", { name: "Show files", exact: true }).click();
  }
  let row = page.getByRole("treeitem").filter({ hasText: name });
  if (!(await row.count())) {
    await page.getByRole("treeitem").filter({ hasText: "src" }).first().click();
    row = page.getByRole("treeitem").filter({ hasText: name });
  }
  await row.first().click();
  await page.getByTestId("file-editor-content").waitFor({ timeout: 45_000 });
  await waitFor(
    async () => (await page.getByTestId("file-editor-content").innerText()).includes(name === "cart.ts" ? "reduce" : name === "receipt.ts" ? "receipt" : "console"),
    `${name} in the editor`,
  );
}
async function editAndSave(appendLine) {
  const editor = page.getByTestId("file-editor-content");
  await editor.click();
  await page.keyboard.press("Meta+ArrowDown");
  await page.keyboard.type(appendLine);
  await waitFor(() => page.getByTestId("file-editor-save").isEnabled(), "draft dirty");
  await page.getByTestId("file-editor-save").click();
  await waitFor(async () => !(await page.getByTestId("file-editor-save").isEnabled()), "draft saved");
}

try {
  console.log(`Editor agent-flow acceptance directory: ${fixture.home}`);
  desktop = await launchDesktop(fixture, "Orvlet editor agent-flow acceptance");
  page = desktop.page;
  page.on("pageerror", (error) => report.errors.push(error.message));
  if (realPort) {
    // Configure the model through the real discovery path: Settings → Model providers → Fetch models.
    await page.getByTestId("task-settings-button").click();
    await page.getByTestId("settings-section-nav-modelProvider").click();
    await page.locator('[data-testid^="model-provider-nav-item"]').filter({ hasText: "Fixture" }).first().click();
    await page.getByTestId("model-provider-fetch-models-button").first().click();
    const discovery = page.getByRole("dialog").filter({ hasText: "fixture-model" });
    await discovery.waitFor({ timeout: 30_000 });
    const apply = discovery.getByRole("button", { name: /^(Apply to|Add) 1 model$/u });
    // The added model is offered again with its new reasoning levels, preselected for the update.
    await discovery.locator('[data-discovery-reasoning-refresh="true"]').waitFor({ timeout: 15_000 });
    report.discoveryReasoningRefreshOffered = true;
    await waitFor(() => apply.isEnabled(), "refreshable model preselected");
    await apply.click();
    await discovery.waitFor({ state: "hidden", timeout: 30_000 });
    const personal = JSON.parse(await readFile(join(fixture.home, ".orvlet/v2/provider_config.json"), "utf8"));
    const rules = personal.config.modelConfigRules;
    const configured = [...rules.providerModelRules, ...rules.manualProviderModelRules].find((rule) => rule.modelId === "fixture-model")?.config;
    report.discoveredModelConfig = { contextWindow: configured?.properties?.contextWindow, reasoningLevels: configured?.optionSpecs?.reasoningLevel?.values };
    assert.deepEqual(report.discoveredModelConfig.reasoningLevels, ["disabled", "enabled"], JSON.stringify(configured));
    report.row1245.push({ name: "Fetch models configures the real model from llama-server (reasoning levels and context window)", ...report.discoveredModelConfig });
    await page.getByText("Back to workspace", { exact: true }).click();
    await page.getByTestId("v4-composer-input").first().waitFor();
  }
  if (!realPort) {
    // The real-model variant needs no agent turn: synthesis is one small editor request.
    await submit("Start a task for this project.");
    await page.getByText("Ready.", { exact: true }).first().waitFor({ timeout: 30_000 });
  }

  // Manual save of cart.ts.
  await openFile("cart.ts");
  await editAndSave("export const DEFAULT_CURRENCY = 'USD';\n");
  assert.match(await readFile(join(workspace, "src/cart.ts"), "utf8"), /DEFAULT_CURRENCY/u);
  report.row1245.push({ name: "Manual edit saved from the real file editor" });

  await openFile("receipt.ts");
  if (!realPort) {
    // Row 1170: the running task reads the open file; a ghost caret and label appear.
    await submit("CMD read the receipt");
    const caret = page.locator("[data-testid='file-editor-content'] .cm-agent-caret, .cm-agent-caret");
    await waitFor(async () => (await caret.count()) > 0, "ghost caret while the task reads the open file", 20_000);
    const label = page.locator(".cm-agent-label").first();
    const labelText = (await label.count()) ? await label.innerText() : "";
    const range = await page.locator(".cm-agent-range").count();
    await shot("ghost-caret-reading");
    report.row1170.push({ name: "A running task's Read of the open file draws a ghost caret", carets: await caret.count(), labelText, rangeLines: range });
    await page.getByText("I looked at the receipt formatting for a while.", { exact: true }).first().waitFor({ timeout: 30_000 });
    await waitFor(
      async () => (await page.locator(".cm-agent-caret:not(.cm-agent-recent)").count()) === 0,
      "active caret ends when the task finishes",
      30_000,
    );
    report.row1170.push({ name: "The active caret ends when the task stops running" });

    // Row 1245: the agent writes the open, clean file; the external change is tracked.
    await submit("CMD write the receipt");
    await waitFor(async () => {
      await approveOnceIfAsked(page);
      return (await readFile(join(workspace, "src/receipt.ts"), "utf8")) === B_AGENT;
    }, "agent write on disk", 45_000);
    // By specs/editor-edit-flow-external-file-changes-v153.md the watcher records the external text
    // for the tracker; it does not replace the clean editor buffer. Record what the buffer shows.
    await page.getByTestId("file-editor-edit-flow").waitFor({ timeout: 20_000 });
    report.row1245.push({
      name: "The task's Write of the open, clean file is recorded through the external-change watcher",
      editorBufferShowsAgentText: (await page.getByTestId("file-editor-content").innerText()).includes("currency: 'EUR'"),
    });
    // The task edits src/main.ts, which is not open in any editor: tracked from the tool call's diff.
    await submit("CMD edit main");
    await waitFor(async () => {
      await approveOnceIfAsked(page);
      return (await readFile(join(workspace, "src/main.ts"), "utf8")) === C_AGENT;
    }, "agent edit of the unopened file on disk", 45_000);
    await page.getByText("Agent step finished.", { exact: true }).nth(1).waitFor({ timeout: 30_000 }).catch(() => {});
  } else {
    await editAndSave("export const RECEIPT_PREFIX = 'Total';\n");
  }

  const panel = page.getByTestId("file-editor-edit-flow");
  await panel.waitFor({ timeout: 20_000 });
  const summary = await panel.innerText();
  if (realPort) assert.match(summary, /You changed 2 files/u);
  else await waitFor(async () => /You changed 3 files/u.test(await panel.innerText()), "the unopened file's agent edit is tracked too", 30_000);
  report.row1245.push({ name: realPort ? "Two manual saves are tracked" : "A manual save, an agent write to the open file and an agent edit of a file that is not open are all tracked", summary: (await panel.innerText()).split("\n")[0] });

  await page.getByTestId("file-editor-edit-flow-suggest").click().catch(() => {});
  const steps = page.getByTestId("file-editor-edit-flow-steps");
  await steps.waitFor({ timeout: realPort ? 120_000 : 30_000 });
  const stepsText = await steps.innerText();
  const panelText = await panel.innerText();
  await shot("edit-flow-steps");
  if (!realPort) {
    assert.match(panelText, /Add a currency option/u);
    assert.equal(synthesisRequests.length, 1);
    assert.match(synthesisRequests[0], /receipt\.ts/u);
    assert.match(synthesisRequests[0], /cart\.ts/u);
    assert.match(synthesisRequests[0], /main\.ts/u);
  }
  report.row1245.push({ name: "Suggest next steps returns an intent and steps from the model", panel: panelText.slice(0, 800), steps: stepsText.slice(0, 600) });

  if (!realPort) {
    const turns = model.turnRequests.length;
    await page.getByTestId("file-editor-edit-flow-continue").click();
    await waitFor(
      () => model.turnRequests.slice(turns).some((body) => /Continue the change I started by hand/u.test(lastUserText(body))),
      "continuation reaches the task's model",
    );
    const sent = lastUserText(model.turnRequests.slice(turns).find((body) => /Continue the change/u.test(lastUserText(body))));
    assert.match(sent, /currency: 'EUR'/u);
    assert.match(sent, /DEFAULT_CURRENCY/u);
    assert.match(sent, /receipt\(\[\], 'EUR'\)/u);
    await page.getByText("Continuing your change.", { exact: true }).first().waitFor({ timeout: 30_000 });
    report.row1245.push({ name: "Continue with agent sends intent, steps and all three diffs to the task" });
  }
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
  await model?.close();
  await delay(100);
  report.limitations = realPort
    ? "Source Electron app, real local GGUF model through llama-server on loopback; synthesis only. No agent-edit, remote or packaged claim."
    : "Source Electron app, scripted loopback model, disposable profile. No remote workspace or packaged build is claimed.";
  await writeFile(join(fixture.home, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
}
