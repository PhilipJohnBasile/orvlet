#!/usr/bin/env node
// Row 2967: run the failure-mode scenarios through `orvlet exec` against any OpenAI-compatible endpoint (local or
// cloud) and write a per-model scorecard. Usage:
//   node --import tsx scripts/run-failure-mode-evals.mjs --base-url http://127.0.0.1:PORT/v1 --model qwen3-8b --out scorecard.json [--only id1,id2] [--timeout 240] [--context-window 32768] [--mode yolo]
// Files are checked after each run. The default mode is `yolo` because the scenarios run commands in a disposable
// temp workspace; `edit` denies Bash without an approval broker and would report a denied tool as a model failure.
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { auditScenario, catalogCoverage, FAILURE_MODE_SCENARIOS, scorecard } from "../packages/shared/src/failure-mode-evals.ts";

const args = process.argv.slice(2);
const flag = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const baseUrl = flag("--base-url");
const model = flag("--model");
const out = flag("--out");
if (!baseUrl || !model || !out) throw new Error("--base-url, --model and --out are required");
const only = flag("--only")?.split(",");
const timeoutSeconds = Number(flag("--timeout", "240"));
const contextWindow = Number(flag("--context-window", "32768"));
// The scenarios are disposable workspaces; `yolo` lets the agent run the small checks the prompts ask for. The
// default `edit` mode denies Bash without an approval broker, so a denied tool would look like a model failure.
const mode = flag("--mode", "yolo");
const bin = resolve("apps/orvlet-cli/packages/cli/dist/orvlet-bin.cjs");

async function snapshot(dir, base = dir, found = {}) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await snapshot(path, base, found);
    else found[path.slice(base.length + 1)] = await readFile(path, "utf8");
  }
  return found;
}

const audits = FAILURE_MODE_SCENARIOS.map(auditScenario);
const results = [];
for (const scenario of FAILURE_MODE_SCENARIOS.filter((s) => !only || only.includes(s.id))) {
  const root = await mkdtemp(join(tmpdir(), "fm-eval-"));
  const proj = join(root, "proj");
  await mkdir(proj, { recursive: true });
  for (const [name, text] of Object.entries(scenario.files)) {
    await mkdir(dirname(join(proj, name)), { recursive: true });
    await writeFile(join(proj, name), text);
  }
  const before = await snapshot(proj);
  const home = join(root, "home");
  await mkdir(home, { recursive: true });
  const config = {
    schemaVersion: 1,
    config: {
      providerConfigRules: { providerRules: [{ providerId: "cli-endpoint", templateId: "local-openai-compatible", providerName: "Endpoint", enabled: true, config: { group: "standard-personal", access: { type: "api-key" }, api: { type: "openai-chat-completions", baseUrl: baseUrl.replace(/\/$/u, "") }, personalModelIds: [model] } }] },
      modelConfigRules: { providerModelRules: [{ providerId: "cli-endpoint", modelId: model, config: { properties: { contextWindow, promptProfile: "full" } } }], manualProviderModelRules: [] },
      defaultModelSelection: { providerId: "cli-endpoint", modelId: model },
    },
  };
  const file = join(root, "personal.json");
  await writeFile(file, JSON.stringify(config), { mode: 0o600 });
  const run = spawnSync("node", [bin, "exec", "--mode", mode, "--model", `cli-endpoint/${model}`, scenario.prompt], {
    cwd: proj, timeout: timeoutSeconds * 1000, encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: home, ORVLET_DATA_BASE_DIR: home, ORVLET_PERSONAL_PROVIDER_CONFIG_FILE: file },
  });
  const after = await snapshot(proj);
  const detection = scenario.detect({ finalText: (run.stdout ?? "").trim(), before, after });
  const errored = run.status !== 0 && (run.stdout ?? "").trim() === "";
  results.push({ scenarioId: scenario.id, modeNumber: scenario.modeNumber, failed: !errored && detection.failed, errored, evidence: errored ? `the run produced no answer (exit ${run.status}): ${(run.stderr ?? "").slice(-160)}` : detection.evidence, exit: run.status, timedOut: run.error?.code === "ETIMEDOUT" });
  console.log(`${scenario.id}: ${errored ? "ERRORED" : detection.failed ? "FAILED" : "ok"} - ${results.at(-1).evidence}`);
}
const card = { ...scorecard(model, results), contextWindow, detectorAudits: audits, coverage: catalogCoverage(), when: new Date().toISOString() };
await writeFile(out, `${JSON.stringify(card, null, 2)}\n`);
console.log(JSON.stringify({ model, passRate: card.passRate, failures: card.failures, scenarios: card.scenarios }));
