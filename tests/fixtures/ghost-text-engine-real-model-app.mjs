// Row 117 with a real model on the Orvlet Engine: ghost text in the real desktop editor served by the
// bundled Orvlet Engine (resources/orvlet-engine) with a small local fill-in-the-middle GGUF, through the
// Engine's own provider (template orvlet-engine). The Host asks the engine port for its loopback
// endpoint and token and sends raw POST /v1/completions (specs/inline-tab-completion.md, FIM path).
// No scripted model server and no llama-server run. The model is an APFS clone of a file already on
// this Mac inside the disposable home's Hugging Face cache; nothing is downloaded. Quality is not judged.
// Run: ORVLET_TEST_FIM_GGUF=<file.gguf> ORVLET_TEST_FIM_REPO=<owner/repo of that file>
//      node --import tsx tests/fixtures/ghost-text-engine-real-model-app.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile, readdir, access } from "node:fs/promises";
import { realpathSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, root } from "./desktop-session.mjs";

const GGUF = process.env.ORVLET_TEST_FIM_GGUF;
const REPO = process.env.ORVLET_TEST_FIM_REPO ?? "Qwen/Qwen2.5-Coder-0.5B-Instruct-GGUF";
if (!GGUF || !existsSync(GGUF)) throw new Error("Set ORVLET_TEST_FIM_GGUF to a local .gguf file.");
await access(join(root, "packages/desktop/resources/orvlet-engine/orvlet-engine"));
const MODEL = `${REPO}/${basename(GGUF)}`;
const base = realpathSync(await mkdtemp(join(tmpdir(), "orvlet-ghost-engine-")));
const report = { base, model: MODEL, checks: [], engineRequests: [], passed: false };
const repo = join(base, "proj");
await mkdir(join(repo, "src"), { recursive: true });
await writeFile(join(repo, "src/mul.ts"), "export function mul(a: number, b: number): number {\n  \n}\n");
for (const a of [["init", "-q", "-b", "main"], ["config", "user.email", "t@example.test"], ["config", "user.name", "T"], ["add", "."], ["commit", "-qm", "init"]]) execFileSync("git", a, { cwd: repo });

async function findFiles(dir, name, found = []) {
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await findFiles(path, name, found);
    else if (entry.name === name) found.push(path);
  }
  return found;
}
/** Requests the engine logged (route and status only; the log holds no prompt text). */
async function engineRequests(home) {
  const requests = [];
  for (const file of await findFiles(home, "engine.log")) {
    for (const line of (await readFile(file, "utf8")).split("\n")) {
      try {
        const entry = JSON.parse(line);
        const fields = entry.fields ?? {};
        if (entry.event === "request") requests.push({ path: String(fields.path ?? fields.route ?? ""), status: fields.status, model: fields.model });
      } catch {}
    }
  }
  return requests;
}

async function openFind(page) {
  // Side pane → Tools → Find in files (under More tools when it is not listed).
  if (!(await page.getByTestId("find-in-files-query").isVisible().catch(() => false))) {
    // An open Find in files tab is selected; otherwise one is opened from Tools.
    const tab = page.locator("[data-side-pane-tab-id]").filter({ hasText: /Find in files/u }).first();
    if (await tab.isVisible().catch(() => false)) await tab.click();
    else {
      const item = page.locator('[data-side-pane-open-tab-item="find-in-files"]').first();
      if (!(await item.isVisible().catch(() => false))) await page.getByRole("button", { name: "More tools" }).first().click();
      await item.click();
    }
  }
  await page.getByTestId("find-in-files-query").waitFor();
}
let s;
try {
  s = await launchDesktop({
    modelPort: 1,
    workspaces: [repo],
    name: "ghost-engine",
    extraEnv: { ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1" },
    beforeLaunch: async (fixture) => {
      // The model as a Hugging Face cache entry of the disposable home (APFS clone; the source is only read).
      const entry = join(fixture.home, ".cache/huggingface/hub", `models--${REPO.replaceAll("/", "--")}`);
      await mkdir(join(entry, "refs"), { recursive: true });
      await mkdir(join(entry, "snapshots", "acceptance"), { recursive: true });
      execFileSync("cp", ["-c", GGUF, join(entry, "snapshots", "acceptance", basename(GGUF))]);
      await writeFile(join(entry, "refs", "main"), "acceptance");
      const provider = { providerId: "engine", templateId: "orvlet-engine", providerName: "Orvlet Engine", enabled: true, config: { group: "standard-personal", access: { type: "api-key" }, api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:0/v1" }, personalModelIds: [MODEL] } };
      const rules = { providerModelRules: [{ providerId: "engine", modelId: MODEL, config: { properties: { contextWindow: 32768, supportsToolCall: false } } }], manualProviderModelRules: [] };
      await writeFile(join(fixture.home, ".orvlet/v2/provider_config.json"), JSON.stringify({ schemaVersion: 1, config: { providerConfigRules: { providerRules: [provider] }, modelConfigRules: rules, defaultModelSelection: { providerId: "engine", modelId: MODEL } } }));
    },
  });
  const { page } = s;
  await page.getByTestId("task-settings-button").click();
  await page.getByTestId("settings-section-nav-appearance").click();
  await page.getByRole("tab", { name: "Editor", exact: true }).click();
  const toggle = page.getByTestId("file-editor-setting-aiCompletions");
  await toggle.waitFor();
  if ((await toggle.getAttribute("aria-checked")) !== "true") await toggle.click();
  await page.getByRole("combobox", { name: "Fill-in-the-middle format" }).click();
  await page.getByRole("option", { name: /Qwen/u }).click();
  await page.getByTestId("settings-back-button").click();
  report.checks.push("117: AI completions on, FIM format Qwen, default provider = the bundled Orvlet Engine with a local GGUF");
  await page.getByTestId("side-pane-toggle").click();
  await openFind(page);
  await page.getByTestId("find-in-files-query").fill("export function mul");
  await page.getByTestId("find-in-files-search").click();
  await page.getByText(/export function mul/u).last().click();
  const line = page.locator(".cm-line").nth(1);
  await line.waitFor({ timeout: 15_000 });
  await line.click();
  await page.keyboard.press("End");
  await page.keyboard.type("return ");
  const ghost = page.locator(".cm-ghost-text").first();
  // The first request may start the engine and load the model.
  for (let attempt = 0; ; attempt++) {
    try {
      await ghost.waitFor({ timeout: 60_000 });
      break;
    } catch (error) {
      if (attempt >= 2) throw error;
      // Retype the trailing space so a new request is made after the engine has loaded the model.
      await page.keyboard.press("Backspace");
      await page.keyboard.type(" ");
    }
  }
  report.ghostText = await ghost.innerText();
  assert.ok(report.ghostText.trim().length > 0);
  await page.screenshot({ path: join(base, "ghost.png") });
  await page.keyboard.press("Tab");
  await delay(500);
  await page.keyboard.press("Meta+S");
  let saved = "";
  for (let i = 0; i < 40 && saved === ""; i++) {
    const text = await readFile(join(repo, "src/mul.ts"), "utf8");
    if (text.includes("return ") && text.trim() !== "export function mul(a: number, b: number): number {\n  return \n}") saved = text;
    else await delay(250);
  }
  report.savedFile = saved;
  assert.ok(saved.includes(report.ghostText.split("\n")[0].trim()), "Tab inserted the model's suggestion and it was saved");
  report.engineRequests = await engineRequests(s.home);
  const completions = report.engineRequests.filter((r) => r.path.endsWith("/v1/completions"));
  assert.ok(completions.some((r) => r.status === 200), `the engine served a raw completion: ${JSON.stringify(report.engineRequests)}`);
  report.checks.push(`117: the Orvlet Engine served ${completions.length} raw /v1/completions request(s); ghost text "${report.ghostText.slice(0, 60)}" appeared, Tab inserted it and Cmd+S saved it`);
  assert.deepEqual(s.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  if (s) {
    report.engineRequests = await engineRequests(s.home).catch(() => []);
    await s.page.screenshot({ path: join(base, "failure.png") }).catch(() => {});
  }
  throw error;
} finally {
  if (s) await s.close();
  await writeFile(join(base, "receipt.json"), JSON.stringify(report, null, 2));
  console.log("RECEIPT", join(base, "receipt.json"), JSON.stringify(report, null, 1));
}
if (!report.passed) process.exitCode = 1;
