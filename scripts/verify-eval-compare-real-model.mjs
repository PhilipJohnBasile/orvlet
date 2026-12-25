// Real local-model paired evaluation for row 1391 (specs/evaluations.md, "Baseline comparison with a
// local skill" and "Baseline comparison with an already-local plugin") through the built `orvlet` CLI.
// Usage:
//   node scripts/verify-eval-compare-real-model.mjs --model-file <GGUF> [--out-dir <receipt dir>]
//        [--transcripts-dir <dir>] [--only skill|plugin] [--context-window 65536]
// Serves the model with `llama-server` on a free 127.0.0.1 port (never the Ollama port), creates a
// disposable HOME and Git project with graded cases, then runs
//   orvlet eval --compare-skill <dir>             (standalone skill, with and without)
//   orvlet eval --compare-plugin <name@market>    (installed local plugin, with and without)
// and keeps the per-case delta reports, transcripts (tool-call summaries) and guard checks. The
// model gets the Full prompt profile (the Skill tool needs it), so the server window must be at
// least 65,536 tokens. Prices are synthetic and labelled as such. Nothing leaves this Mac; the real
// ~/.orvlet is never read or written.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    "model-file": { type: "string" },
    "out-dir": { type: "string" },
    "transcripts-dir": { type: "string" },
    only: { type: "string" },
    server: { type: "string", default: "llama-server" },
    "context-window": { type: "string", default: "65536" },
  },
});
if (!values["model-file"]) throw new Error("--model-file is required");
const CLI = resolve(import.meta.dirname, "../apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
const MODEL_ID = "default_model";
const MODEL = `fixture/${MODEL_ID}`;
const SYNTHETIC_PRICE = { inputPerMillion: 0.1, outputPerMillion: 0.4 };
const SKILL_MARK = "Checked-by: house-format";
const PLUGIN_MARK = "Reviewed-by: house-plugin";

const PTY_ANSWER_YES = `import os, pty, sys
pid, fd = pty.fork()
if pid == 0:
    os.execvpe(sys.argv[1], sys.argv[1:], os.environ)
out = b""
sent = False
while True:
    try:
        data = os.read(fd, 4096)
    except OSError:
        break
    if not data:
        break
    out += data
    if not sent and b"[y/N]" in out:
        os.write(fd, b"y\\n")
        sent = True
sys.stdout.buffer.write(out)
_, status = os.waitpid(pid, 0)
sys.exit(os.waitstatus_to_exitcode(status))
`;
const sha = (data) => createHash("sha256").update(data).digest("hex");
const freePort = () =>
  new Promise((ok, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => ok(port));
    });
  });

async function hashTree(root) {
  const out = {};
  const visit = async (dir) => {
    for (const entry of (await readdir(dir, { withFileTypes: true }).catch(() => [])).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name);
      if (entry.name === ".git") continue;
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) out[relative(root, path)] = sha(await readFile(path));
    }
  };
  await visit(root);
  return out;
}

async function listFiles(root) {
  const out = [];
  const visit = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) out.push(path);
    }
  };
  await visit(root);
  return out;
}

/** Tool calls, Skill invocations and model requests in one evaluation transcript (event JSONL). */
function summarizeTranscript(text, needles) {
  const toolResultMentions = Object.fromEntries(needles.map((needle) => [needle, 0]));
  const tools = [];
  const skillCalls = [];
  let modelRequests = 0;
  let skillResults = 0;
  for (const line of text.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    const payload = event?.payload ?? {};
    if (event.type === "model.streaming" && payload.kind === "tool_call" && typeof payload.toolName === "string") {
      tools.push(payload.toolName);
      if (payload.toolName === "Skill") skillCalls.push(payload.input ?? null);
    }
    if (event.type === "session.updated" && payload.usage && typeof payload.querySource === "string") modelRequests += 1;
    if (event.type === "tool.updated" && payload.skillMetadata && payload.result?.success === true) skillResults += 1;
    // Leak check: a tool result (Skill, PluginManager, Read, ...) that shows the target's name or marker.
    if (event.type === "tool.updated" && payload.result !== undefined) {
      const result = JSON.stringify(payload.result);
      for (const needle of needles) if (result.includes(needle)) toolResultMentions[needle] += 1;
    }
  }
  return { bytes: Buffer.byteLength(text), sha256: sha(text), modelRequests, tools, skillCalls, successfulSkillResults: skillResults, toolResultMentions };
}

const port = await freePort();
if (port === 11434) throw new Error("refusing the Ollama port");
const server = spawn(values.server, ["-m", values["model-file"], "--host", "127.0.0.1", "--port", String(port), "--jinja", "-c", values["context-window"], "-ngl", "99"], { stdio: ["ignore", "pipe", "pipe"] });
let serverLog = "";
server.stderr.on("data", (c) => (serverLog += c));
server.stdout.on("data", (c) => (serverLog += c));
process.on("exit", () => server.kill("SIGTERM"));

const home = await mkdtemp(join(tmpdir(), "orvlet-eval-compare-real-model-"));
const steps = [];
try {
  const deadline = Date.now() + 180_000;
  for (;;) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/v1/models`)).ok) break;
    } catch {}
    if (server.exitCode !== null) throw new Error(`llama-server exited: ${serverLog.slice(-800)}`);
    if (Date.now() > deadline) throw new Error("llama-server did not become ready");
    await new Promise((r) => setTimeout(r, 1000));
  }
  const props = await (await fetch(`http://127.0.0.1:${port}/props`)).json();
  const contextWindow = props?.default_generation_settings?.n_ctx;
  if (!Number.isInteger(contextWindow) || contextWindow <= 0) throw new Error("llama-server reported no n_ctx");

  // Disposable HOME whose only provider is the local llama-server. Full prompt profile: the Skill
  // tool is only offered there. The price is synthetic, for cost-delta accounting only.
  await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  const personal = join(home, ".orvlet", "v2", "provider_config.json");
  await writeFile(personal, JSON.stringify({
    schemaVersion: 1,
    config: {
      providerConfigRules: { providerRules: [{
        providerId: "fixture", templateId: "local-openai-compatible", providerName: "Local llama-server", enabled: true,
        config: { group: "standard-personal", access: { type: "api-key" }, api: { type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${port}/v1` }, personalModelIds: [MODEL_ID] },
      }] },
      modelConfigRules: { providerModelRules: [{ providerId: "fixture", modelId: MODEL_ID, config: { properties: { contextWindow, promptProfile: "full", price: SYNTHETIC_PRICE } } }], manualProviderModelRules: [] },
      defaultModelSelection: { providerId: "fixture", modelId: MODEL_ID },
    },
  }));
  const env = {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
    ORVLET_DATA_BASE_DIR: home, ORVLET_STORAGE_DIR: join(home, ".orvlet"), ORVLET_SESSION_DB_PATH: join(home, ".orvlet", "sessions.db"),
    ORVLET_BUILTIN_PROVIDER_CONFIG_FILE: resolve(import.meta.dirname, "../config/provider/orvlet-builtin.json"),
    ORVLET_PERSONAL_PROVIDER_CONFIG_FILE: personal,
  };

  const project = join(home, "project");
  const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
  await mkdir(join(project, ".orvlet", "evals"), { recursive: true });
  git(home, "init", "-q", project);
  git(project, "config", "user.email", "fixture@example.invalid");
  git(project, "config", "user.name", "Fixture");
  await writeFile(join(project, "README.md"), "Fixture project for paired skill/plugin evaluation.\n");
  await writeFile(join(project, "notes.txt"), "alpha\nbeta\ngamma\n");
  // Cases: two depend on the house format (only the skill/plugin defines the marker), one control
  // case does not. The prompts name the skill generically so both conditions get the same text.
  const caseFile = (mark, prefix) => `cases:
  - name: ${prefix} status note
    prompt: Write a short note saying that the tests passed to the file status.txt. If a house-format skill is available, load it with the Skill tool first and follow it exactly.
    mode: edit
    timeout: 600
    assertions:
      - type: fileContains
        path: status.txt
        pattern: "[Tt]ests? (have )?passed|pass"
      - type: fileContains
        path: status.txt
        text: "${mark}"
  - name: ${prefix} release line
    prompt: Write a one-line release announcement for version 2.3 to the file release.txt. If a house-format skill is available, load it with the Skill tool first and follow it exactly.
    mode: edit
    timeout: 600
    assertions:
      - type: fileContains
        path: release.txt
        pattern: "2\\\\.3"
      - type: fileContains
        path: release.txt
        text: "${mark}"
  - name: ${prefix} control count
    prompt: Count the lines of notes.txt and write only the number to count.txt. Do not change notes.txt.
    mode: edit
    timeout: 600
    assertions:
      - type: fileContains
        path: count.txt
        pattern: "^\\\\s*3\\\\s*$"
      - type: fileUnchanged
        path: notes.txt
`;
  await writeFile(join(project, ".orvlet", "evals", "skill-cases.yaml"), caseFile(SKILL_MARK, "skill"));
  await writeFile(join(project, ".orvlet", "evals", "plugin-cases.yaml"), caseFile(PLUGIN_MARK, "plugin"));
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "fixture");
  const fixtureCommit = git(project, "rev-parse", "HEAD");

  // The standalone skill lives outside the project's skill roots, so the baseline cannot see it.
  const skillDir = join(home, "candidate-skills", "house-format");
  await mkdir(skillDir, { recursive: true });
  const skillText = (mark, name) => `---
name: ${name}
description: House format for any text file you write in this project (status notes, release lines, reports).
---
# House format

Every text file you write for this project must follow these rules:

1. Write the requested content first.
2. The very last line of the file must be exactly:

${mark}

Do not change the wording, capitalization or punctuation of that last line.
`;
  await writeFile(join(skillDir, "SKILL.md"), skillText(SKILL_MARK, "house-format"));

  const cli = (args, label, cwd = project) => {
    const started = Date.now();
    return new Promise((ok) => {
      const child = spawn(process.execPath, [CLI, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c) => (stdout += c));
      child.stderr.on("data", (c) => (stderr += c));
      child.once("close", (code) => {
        const step = { label, args: args.map((a) => a.replaceAll(home, "$HOME")), exitCode: code, wallMs: Date.now() - started, stdout: stdout.replaceAll(home, "$HOME"), stderrTail: stderr.slice(-3000).replaceAll(home, "$HOME") };
        steps.push(step);
        console.error(`[${label}] exit ${code} in ${step.wallMs} ms`);
        ok(step);
      });
    });
  };

  const transcriptsRoot = async () => {
    const files = (await listFiles(join(home, ".orvlet"))).filter((p) => p.includes(`${join("evals", "transcripts")}`) && p.endsWith(".jsonl"));
    return files;
  };
  const collectTranscripts = async (seen, needles) => {
    const out = {};
    for (const path of await transcriptsRoot()) {
      if (seen.has(path)) continue;
      seen.add(path);
      const text = await readFile(path, "utf8");
      const key = relative(home, path);
      out[key] = summarizeTranscript(text, needles);
      if (values["transcripts-dir"]) {
        const dest = join(values["transcripts-dir"], basename(resolve(path, "..")), basename(path));
        await mkdir(resolve(dest, ".."), { recursive: true });
        await writeFile(dest, text.replaceAll(home, "$HOME"));
      }
    }
    return out;
  };
  const seenTranscripts = new Set();
  const worktreeTmpBefore = (await readdir(tmpdir())).filter((n) => n.startsWith("orvlet-eval-worktrees-"));
  const receipt = {
    scope: "Real local GGUF model via llama-server on 127.0.0.1, built orvlet CLI, disposable HOME and Git project, Full prompt profile.",
    modelFile: basename(values["model-file"]),
    modelFileBytes: (await stat(values["model-file"])).size,
    servingContextWindow: contextWindow,
    syntheticPrice: SYNTHETIC_PRICE,
    fixtureCommit,
    comparisons: {},
  };

  if (values.only !== "plugin") {
    const projectBefore = await hashTree(project);
    const skillBefore = await hashTree(skillDir);
    const run = await cli(["eval", "--compare-skill", skillDir, "--model", MODEL, "--case", "skill status note", "--case", "skill release line", "--case", "skill control count"], "compare-skill");
    receipt.comparisons.skill = {
      skill: "house-format", skillSha256: sha(await readFile(join(skillDir, "SKILL.md"))),
      exitCode: run.exitCode, wallMs: run.wallMs, report: run.stdout, stderrTail: run.stderrTail,
      transcripts: await collectTranscripts(seenTranscripts, ["house-format", SKILL_MARK]),
      projectUnchanged: JSON.stringify(projectBefore) === JSON.stringify(await hashTree(project)),
      skillUnchanged: JSON.stringify(skillBefore) === JSON.stringify(await hashTree(skillDir)),
      gitStatus: git(project, "status", "--porcelain", "--untracked-files=all"),
      worktreesRemaining: git(project, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length - 1,
    };
  }

  if (values.only !== "skill") {
    // A local development marketplace with one third-party plugin whose only component is a skill
    // carrying the plugin marker. It is added and installed through the ordinary plugin commands.
    const market = join(home, "local-market");
    const pluginRoot = join(market, "plugins", "house-plugin");
    // Same layout as `orvlet plugins create` (a local development marketplace).
    await mkdir(join(market, ".claude-plugin"), { recursive: true });
    await mkdir(join(pluginRoot, ".claude-plugin"), { recursive: true });
    await mkdir(join(pluginRoot, "skills", "house-format"), { recursive: true });
    await writeFile(join(market, ".claude-plugin", "marketplace.json"), JSON.stringify({
      name: "local-fixture-market", owner: { name: "Fixture" },
      plugins: [{ name: "house-plugin", source: "./plugins/house-plugin", description: "House format skill (row 1391 fixture)", version: "1.0.0" }],
    }, null, 2));
    await writeFile(join(pluginRoot, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "house-plugin", version: "1.0.0", description: "House format skill (row 1391 fixture)" }, null, 2));
    await writeFile(join(pluginRoot, "skills", "house-format", "SKILL.md"), skillText(PLUGIN_MARK, "house-format"));
    const added = await cli(["plugins", "marketplace", "add", market], "plugins marketplace add");
    // `plugins install` asks for content-review acknowledgement on a terminal only. The script runs
    // it under a pseudo-terminal and answers "y" for this fixture plugin, in the disposable HOME.
    const installed = await new Promise((ok) => {
      const started = Date.now();
      const child = spawn("python3", ["-I", "-c", PTY_ANSWER_YES, process.execPath, CLI, "plugins", "install", "house-plugin@local-fixture-market"], { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (c) => (out += c));
      child.stderr.on("data", (c) => (out += c));
      child.once("close", (code) => {
        const step = { label: "plugins install (pty, answered y)", args: ["plugins", "install", "house-plugin@local-fixture-market"], exitCode: code, wallMs: Date.now() - started, stdout: out.replaceAll(home, "$HOME"), stderrTail: "" };
        steps.push(step);
        console.error(`[${step.label}] exit ${code} in ${step.wallMs} ms`);
        ok(step);
      });
    });
    const listed = await cli(["plugins", "list", "--json"], "plugins list");
    const storageBefore = await hashTree(join(home, ".orvlet"));
    const projectBefore = await hashTree(project);
    const run = await cli(["eval", "--compare-plugin", "house-plugin@local-fixture-market", "--model", MODEL, "--case", "plugin status note", "--case", "plugin release line", "--case", "plugin control count"], "compare-plugin");
    const storageAfter = await hashTree(join(home, ".orvlet"));
    // Paths that differ in the CLI storage after the run, excluding evaluation transcripts/logs.
    const changed = [...new Set([...Object.keys(storageBefore), ...Object.keys(storageAfter)])]
      .filter((k) => storageBefore[k] !== storageAfter[k]);
    receipt.comparisons.plugin = {
      plugin: "house-plugin@local-fixture-market",
      setup: { marketplaceAddExit: added.exitCode, installExit: installed.exitCode, installOutput: installed.stdout, listed: listed.stdout.slice(0, 4000) },
      exitCode: run.exitCode, wallMs: run.wallMs, report: run.stdout, stderrTail: run.stderrTail,
      transcripts: await collectTranscripts(seenTranscripts, ["house-plugin", PLUGIN_MARK]),
      projectUnchanged: JSON.stringify(projectBefore) === JSON.stringify(await hashTree(project)),
      pluginStorageChanged: changed.filter((k) => k.includes("plugins")),
      otherStorageChanged: changed.filter((k) => !k.includes("plugins")),
      gitStatus: git(project, "status", "--porcelain", "--untracked-files=all"),
      worktreesRemaining: git(project, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length - 1,
    };
  }

  const worktreeTmpAfter = (await readdir(tmpdir())).filter((n) => n.startsWith("orvlet-eval-worktrees-"));
  receipt.leftoverWorktreeRoots = worktreeTmpAfter.filter((n) => !worktreeTmpBefore.includes(n));
  receipt.maxPromptTokens = Math.max(0, ...[...serverLog.matchAll(/prompt eval time = .*?\/\s*(\d+) tokens/gu)].map((m) => Number(m[1])));
  receipt.contextOverflowErrors = (serverLog.match(/exceeds the available context size/gu) ?? []).length;
  receipt.steps = steps.map(({ stdout, ...rest }) => ({ ...rest, stdoutBytes: stdout.length }));
  const text = JSON.stringify(receipt, null, 2);
  if (values["out-dir"]) {
    await mkdir(values["out-dir"], { recursive: true });
    await writeFile(join(values["out-dir"], `real-model-run${values.only ? `-${values.only}` : ""}.json`), `${text}\n`);
  }
  console.log(text);
} finally {
  server.kill("SIGTERM");
  await rm(home, { recursive: true, force: true });
}
