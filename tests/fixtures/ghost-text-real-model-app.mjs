// Row 117 with a real model: ghost text in the real desktop editor served by llama.cpp's llama-server
// with a small local GGUF on its own loopback port (never Ollama's 11434). The keyless local
// provider points at that server; fill-in-the-middle format Qwen. Quality is not judged.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import { realpathSync, existsSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop } from "./desktop-session.mjs";

const GGUF = process.env.ORVLET_TEST_FIM_GGUF;
const SERVER = process.env.ORVLET_TEST_LLAMA_SERVER ?? "/opt/homebrew/bin/llama-server";
if (!GGUF || !existsSync(GGUF)) throw new Error("Set ORVLET_TEST_FIM_GGUF to a local .gguf file.");
const port = await new Promise((resolve) => {
  const server = createServer();
  server.listen(0, "127.0.0.1", () => {
    const { port: free } = server.address();
    server.close(() => resolve(free));
  });
});
const base = realpathSync(await mkdtemp(join(tmpdir(), "orvlet-ghost-real-")));
const report = { base, model: GGUF.split("/").at(-1), port, checks: [], passed: false };
const repo = join(base, "proj");
await mkdir(join(repo, "src"), { recursive: true });
await writeFile(join(repo, "src/mul.ts"), "export function mul(a: number, b: number): number {\n  \n}\n");
for (const a of [["init", "-q", "-b", "main"], ["config", "user.email", "t@example.test"], ["config", "user.name", "T"], ["add", "."], ["commit", "-qm", "init"]]) execFileSync("git", a, { cwd: repo });
const llama = spawn(SERVER, ["-m", GGUF, "--host", "127.0.0.1", "--port", String(port), "-c", "2048", "--offline"], { stdio: ["ignore", "pipe", "pipe"], detached: true });
const llamaLog = [];
llama.stdout.on("data", (c) => llamaLog.push(String(c)));
llama.stderr.on("data", (c) => llamaLog.push(String(c)));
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
  for (let i = 0; i < 240; i++) {
    const ok = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok).catch(() => false);
    if (ok) break;
    await delay(250);
  }
  s = await launchDesktop({
    modelPort: port,
    workspaces: [repo],
    name: "ghost-real",
    beforeLaunch: async (fixture) => {
      const file = join(fixture.home, ".orvlet", "v2", "provider_config.json");
      const config = JSON.parse(await readFile(file, "utf8"));
      config.config.providerConfigRules.providerRules[0].config.api.baseUrl = `http://127.0.0.1:${port}/v1`;
      await writeFile(file, JSON.stringify(config));
    },
  });
  const { page } = s;
  await page.getByTestId("task-settings-button").click();
  await page.getByTestId("settings-section-nav-appearance").click();
  // File editor settings are on Appearance → Editor (sub-tabs since the layout pass).
  await page.getByRole("tab", { name: "Editor", exact: true }).click();
  const toggle = page.getByTestId("file-editor-setting-aiCompletions");
  await toggle.waitFor();
  if ((await toggle.getAttribute("aria-checked")) !== "true") await toggle.click();
  await page.getByRole("combobox", { name: "Fill-in-the-middle format" }).click();
  await page.getByRole("option", { name: /Qwen/u }).click();
  await page.getByTestId("settings-back-button").click();
  report.checks.push("117: AI completions on, FIM format Qwen, provider = llama-server on a private loopback port");
  await page.getByTestId("v4-composer-input").click();
  await page.keyboard.type("hello");
  await page.keyboard.press("Enter");
  await delay(4000);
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
  await ghost.waitFor({ timeout: 45_000 });
  report.ghostText = await ghost.innerText();
  assert.ok(report.ghostText.trim().length > 0);
  await page.screenshot({ path: join(base, "ghost.png") });
  await page.keyboard.press("Tab");
  await delay(500);
  await page.keyboard.press("Meta+S");
  let saved = "";
  for (let i = 0; i < 40 && saved === "" ; i++) {
    const text = await readFile(join(repo, "src/mul.ts"), "utf8");
    if (text.includes("return ") && text.trim() !== "export function mul(a: number, b: number): number {\n  return \n}") saved = text;
    else await delay(250);
  }
  report.savedFile = saved;
  assert.ok(saved.includes(report.ghostText.split("\n")[0].trim()), "Tab inserted the model's suggestion and it was saved");
  // No scripted model server runs here: llama-server is the provider's only endpoint. Its default log
  // level prints per-task timings, not request routes, so count the tasks it served (chat included).
  report.llamaServedTasks = llamaLog.join("").split("\n").filter((l) => /print_timing.*prompt eval time/u.test(l)).length;
  report.checks.push(`117: the real model on llama-server produced ghost text "${report.ghostText.slice(0, 60)}"; Tab inserted it and Cmd+S saved it`);
  assert.deepEqual(s.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  if (s) await s.page.screenshot({ path: join(base, "failure.png") }).catch(() => {});
  throw error;
} finally {
  if (s) await s.close();
  try { process.kill(-llama.pid, "SIGKILL"); } catch {}
  report.llamaLogTail = llamaLog.join("").split("\n").slice(-8);
  await writeFile(join(base, "receipt.json"), JSON.stringify(report, null, 2));
  console.log("RECEIPT", join(base, "receipt.json"), JSON.stringify({ ...report, llamaLogTail: undefined }, null, 1));
}
if (!report.passed) process.exitCode = 1;
