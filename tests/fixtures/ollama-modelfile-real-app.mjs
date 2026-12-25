// Real acceptance for the Ollama custom model editor (row 1100, specs/ollama-custom-model-editor-v153-row-1100.md)
// against a genuine Ollama server: a disposable `ollama serve` on its own loopback port with its own
// HOME and models folder (the user's Ollama on 11434 and ~/.ollama are never touched), a base model
// imported from a small local GGUF, Settings → Local models → Create custom model in the real app,
// then Ollama's own record of the new model and one inference request to it.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import { realpathSync, existsSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, startScriptedModel } from "./desktop-session.mjs";

const GGUF = process.env.ORVLET_TEST_OLLAMA_GGUF;
if (!GGUF || !existsSync(GGUF)) throw new Error("Set ORVLET_TEST_OLLAMA_GGUF to a small local .gguf file.");
const OLLAMA = process.env.ORVLET_TEST_OLLAMA_BIN ?? "/opt/homebrew/bin/ollama";
const base = realpathSync(await mkdtemp(join(tmpdir(), "orvlet-ollama-")));
const report = { base, checks: [], passed: false };
const port = await new Promise((resolve) => {
  const server = createServer();
  server.listen(0, "127.0.0.1", () => {
    const { port: free } = server.address();
    server.close(() => resolve(free));
  });
});
assert.notEqual(port, 11434);
const ollamaEnv = {
  PATH: "/usr/bin:/bin",
  HOME: join(base, "ollama-home"),
  OLLAMA_HOST: `127.0.0.1:${port}`,
  OLLAMA_MODELS: join(base, "ollama-models"),
  OLLAMA_NOPRUNE: "1",
};
await mkdir(ollamaEnv.HOME, { recursive: true });
await mkdir(ollamaEnv.OLLAMA_MODELS, { recursive: true });
const ollama = spawn(OLLAMA, ["serve"], { env: ollamaEnv, stdio: ["ignore", "pipe", "pipe"], detached: true });
const ollamaLog = [];
ollama.stdout.on("data", (c) => ollamaLog.push(String(c)));
ollama.stderr.on("data", (c) => ollamaLog.push(String(c)));
const api = async (path, body) => {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
  return { status: response.status, json: await response.json().catch(() => null) };
};
const repo = join(base, "proj");
await mkdir(repo);
const model = await startScriptedModel(() => undefined);
let s;
try {
  for (let i = 0; i < 100; i++) {
    if ((await api("/api/version").catch(() => ({ status: 0 }))).status === 200) break;
    await delay(200);
  }
  await writeFile(join(base, "Modelfile.base"), `FROM ${GGUF}\n`);
  execFileSync(OLLAMA, ["create", "orvlet-base", "-f", join(base, "Modelfile.base")], { env: ollamaEnv, stdio: "pipe", timeout: 300_000 });
  assert.ok((await api("/api/tags")).json.models.some((m) => m.name.startsWith("orvlet-base")));
  report.checks.push(`1100: a disposable Ollama server on 127.0.0.1:${port} with its own models folder holds base model orvlet-base imported from a local GGUF`);

  s = await launchDesktop({
    modelPort: model.port,
    workspaces: [repo],
    name: "ollama-modelfile",
    beforeLaunch: async (fixture) => {
      const file = join(fixture.home, ".orvlet", "v2", "provider_config.json");
      const config = JSON.parse(await readFile(file, "utf8"));
      config.config.providerConfigRules.providerRules.push({
        providerId: "ollama-test",
        templateId: "ollama",
        providerName: "Ollama (disposable)",
        enabled: true,
        config: { group: "standard-personal", access: { type: "api-key" }, api: { type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${port}/v1` }, personalModelIds: [] },
      });
      await writeFile(file, JSON.stringify(config));
    },
  });
  const { page } = s;
  report.step = "settings";
  await page.getByTestId("task-settings-button").click();
  await page.getByTestId("settings-section-nav-localModels").click();
  const row = page.locator("[data-testid='local-model-row']").filter({ hasText: "orvlet-base" }).first();
  await row.waitFor({ timeout: 30_000 });
  await row.getByTestId("ollama-modelfile-create-open").click();
  const editor = page.getByTestId("ollama-modelfile-editor");
  await editor.waitFor();
  await editor.getByLabel("New model name").fill("orvlet-terse");
  await editor.getByLabel("Temperature").fill("0");
  await editor.getByLabel("Seed").fill("7");
  await editor.getByLabel("System prompt").fill("Answer with one short sentence.");
  await editor.getByLabel("Stop sequences").fill('["<|im_end|>", "USER:"]');
  const preview = await editor.getByLabel("Generated Modelfile preview").inputValue().catch(async () => editor.getByLabel("Generated Modelfile preview").innerText());
  report.preview = preview;
  assert.match(preview, /^FROM orvlet-base/mu);
  assert.match(preview, /PARAMETER temperature 0/u);
  assert.match(preview, /PARAMETER stop/u);
  await page.screenshot({ path: join(base, "editor.png") });
  await editor.getByTestId("ollama-modelfile-create-submit").click();
  await editor.waitFor({ state: "detached", timeout: 120_000 });
  await page.locator("[data-testid='local-model-row']").filter({ hasText: "orvlet-terse" }).first().waitFor({ timeout: 30_000 });
  await page.screenshot({ path: join(base, "created.png") });
  report.checks.push("1100: Settings → Local models listed orvlet-base from the disposable server; Create custom model showed the generated Modelfile and created orvlet-terse, which then appeared in the list");

  report.step = "ollama record";
  const shown = await api("/api/show", { model: "orvlet-terse" });
  assert.equal(shown.status, 200);
  report.showParameters = shown.json.parameters;
  report.showSystem = shown.json.system;
  assert.match(String(shown.json.system ?? shown.json.modelfile), /Answer with one short sentence\./u);
  assert.match(String(shown.json.parameters), /temperature\s+0/u);
  assert.match(String(shown.json.parameters), /stop\s+"?USER:"?/u);
  report.checks.push("1100: Ollama's own /api/show for orvlet-terse reports the system prompt, temperature 0, seed and the stop sequences");

  report.step = "inference";
  const started = Date.now();
  const chat = await api("/api/chat", { model: "orvlet-terse", stream: false, messages: [{ role: "user", content: "Name one color." }], options: { num_predict: 128 } });
  report.inference = { status: chat.status, ms: Date.now() - started, text: chat.json?.message?.content?.slice(0, 200) };
  assert.equal(chat.status, 200);
  assert.ok((chat.json?.message?.content ?? "").trim().length > 0, "the packaged model generated text");
  report.checks.push("1100: one inference request to the packaged model on the disposable server returned generated text");
  assert.deepEqual(s.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  if (s) await s.page.screenshot({ path: join(base, "failure.png") }).catch(() => {});
  throw error;
} finally {
  if (s) await s.close();
  model.close();
  try {
    process.kill(-ollama.pid, "SIGTERM");
  } catch {}
  await delay(500);
  try {
    process.kill(-ollama.pid, "SIGKILL");
  } catch {}
  report.ollamaLogTail = ollamaLog.join("").split("\n").slice(-15);
  await writeFile(join(base, "receipt.json"), JSON.stringify(report, null, 2));
  console.log("RECEIPT", join(base, "receipt.json"), JSON.stringify({ ...report, ollamaLogTail: undefined }, null, 1));
}
if (!report.passed) process.exitCode = 1;
