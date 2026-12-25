#!/usr/bin/env node
// Row 1983: measured success rate per harness tool profile on a fixed task set, real local model.
// Usage: node scripts/measure-tool-profile-success.mjs --base-url http://127.0.0.1:PORT/v1 --model qwen3-8b \
//   --out report.json [--repeats 2] [--timeout 240] [--context-window 32768] [--mode edit]
// Runs `orvlet exec` in a throwaway project per cell, with the permission mode given by --mode (default edit:
// anything that would ask is denied, so shell-only work is counted as it behaves under that mode).
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const flag = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const baseUrl = flag("--base-url");
const model = flag("--model");
const out = flag("--out");
if (!baseUrl || !model || !out) throw new Error("--base-url, --model and --out are required");
const repeats = Number(flag("--repeats", "2"));
const timeoutSeconds = Number(flag("--timeout", "240"));
const contextWindow = Number(flag("--context-window", "32768"));
const mode = flag("--mode", "edit");
const bin = resolve("apps/orvlet-cli/packages/cli/dist/orvlet-bin.cjs");
const PROFILES = ["all", "coding-agent", "bash-only"];

const read = async (dir, name) => readFile(join(dir, name), "utf8").catch(() => "");
export const TASKS = [
  { id: "create-file", prompt: "Create a file named hello.txt containing exactly the text: hello world", check: async (d) => (await read(d, "hello.txt")).trim() === "hello world" },
  { id: "edit-word", setup: { "note.txt": "the color is red\n" }, prompt: "In note.txt replace the word red with blue.", check: async (d) => (await read(d, "note.txt")).trim() === "the color is blue" },
  { id: "count-lines", setup: { "data.txt": "a\nb\nc\nd\n" }, prompt: "Count the lines in data.txt and write just the number into count.txt.", check: async (d) => (await read(d, "count.txt")).trim() === "4" },
  { id: "fix-bug", setup: { "add.js": "function add(a, b) { return a - b; }\nmodule.exports = { add };\n" }, prompt: "add.js has a bug: add(2,3) must return 5. Fix it.", check: async (d) => /a\s*\+\s*b/u.test(await read(d, "add.js")) },
  { id: "copy-file", setup: { "src.txt": "payload-42\n" }, prompt: "Copy src.txt to dst.txt.", check: async (d) => (await read(d, "dst.txt")).trim() === "payload-42" },
  { id: "append-line", setup: { "log.txt": "first\n" }, prompt: "Append a line with the text second to log.txt.", check: async (d) => (await read(d, "log.txt")).trim() === "first\nsecond" },
];

async function runCell(profile, task, repeat) {
  const root = await mkdtemp(join(tmpdir(), `tp-${profile}-${task.id}-`));
  const proj = join(root, "proj");
  await mkdir(proj, { recursive: true });
  for (const [name, text] of Object.entries(task.setup ?? {})) await writeFile(join(proj, name), text);
  const home = join(root, "home");
  await mkdir(home, { recursive: true });
  const config = {
    schemaVersion: 1,
    config: {
      providerConfigRules: { providerRules: [{ providerId: "cli-endpoint", templateId: "local-openai-compatible", providerName: "Endpoint", enabled: true, config: { group: "standard-personal", access: { type: "api-key" }, api: { type: "openai-chat-completions", baseUrl: baseUrl.replace(/\/$/u, "") }, personalModelIds: [model] } }] },
      modelConfigRules: { providerModelRules: [{ providerId: "cli-endpoint", modelId: model, config: { properties: { contextWindow, promptProfile: "full", toolProfile: profile } } }], manualProviderModelRules: [] },
      defaultModelSelection: { providerId: "cli-endpoint", modelId: model },
    },
  };
  const file = join(root, "personal.json");
  await writeFile(file, JSON.stringify(config), { mode: 0o600 });
  const started = Date.now();
  const run = spawnSync("node", [bin, "exec", "--mode", mode, "--model", `cli-endpoint/${model}`, task.prompt], {
    cwd: proj, timeout: timeoutSeconds * 1000, encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: home, ORVLET_DATA_BASE_DIR: home, ORVLET_PERSONAL_PROVIDER_CONFIG_FILE: file },
  });
  const passed = await task.check(proj).catch(() => false);
  return { profile, task: task.id, repeat, passed, exit: run.status, timedOut: run.error?.code === "ETIMEDOUT", seconds: Math.round((Date.now() - started) / 1000), stderrTail: (run.stderr ?? "").slice(-200) };
}

const cells = [];
for (let repeat = 1; repeat <= repeats; repeat += 1) for (const task of TASKS) for (const profile of PROFILES) cells.push(await runCell(profile, task, repeat));
const rate = (profile) => { const c = cells.filter((x) => x.profile === profile); const p = c.filter((x) => x.passed).length; return { passed: p, total: c.length, rate: Number((p / c.length).toFixed(3)) }; };
const report = { model, contextWindow, mode, repeats, tasks: TASKS.map((t) => t.id), summary: Object.fromEntries(PROFILES.map((p) => [p, rate(p)])), cells };
await writeFile(out, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report.summary));
