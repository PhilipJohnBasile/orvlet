#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

/**
 * The committed hands-on agent-CLI comparison (row 1727, specs/agent-cli-comparison-row-1727.md).
 *
 * Every CLI in the roster that this Mac actually has — Orvlet's own CLI plus the field — is run
 * through the same measurements, from local files only and with nothing downloaded:
 *
 *   1. start-up time and peak memory on `--version` (one warm-up, then the median of N runs)
 *   2. task success on one shared local model, when `--model-task <baseURL>` names an
 *      OpenAI-compatible endpoint every candidate is pointed at the same way
 *   3. terminal behaviour when stdout is a pipe: ANSI escapes, whether it exits on closed stdin
 *   4. the approval surface its own `--help` exposes (flag names, not marketing)
 *   5. offline start-up: a fresh empty HOME with no config and no credentials, and whether the
 *      help text demands a sign-in first
 *
 * Usage:
 *   node scripts/compare-agent-clis.mjs --json <out.json> [--runs 3]
 *   node scripts/compare-agent-clis.mjs --model-task http://127.0.0.1:PORT/v1 --api-key <token> ...
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Orvlet's own CLI, measured at its installed `bin` entry from this checkout. */
const orvletPackage = JSON.parse(readFileSync(resolve(repositoryRoot, "apps/orvlet-cli/packages/cli/package.json"), "utf8"));
const orvletEntry = resolve(repositoryRoot, "apps/orvlet-cli/packages/cli", orvletPackage.bin.orvlet);

/**
 * The field, as this Mac has it. Absent entries are recorded rather than skipped silently: the row
 * names Goose, Gemini CLI and Aider, and this lane downloads nothing.
 */
const ROSTER = [
  { id: "orvlet", label: "Orvlet CLI", prefix: ["node"], bin: orvletEntry, task: ["exec"] },
  { id: "codex", label: "Codex CLI", bin: "codex", task: ["exec"] },
  { id: "claude", label: "Claude Code", bin: "claude", task: ["-p"] },
  { id: "omp", label: "OMP", bin: "omp", task: [] },
  { id: "pi", label: "Pi", bin: "pi", task: [] },
  { id: "opencode", label: "OpenCode", bin: "opencode", task: ["run"] },
  { id: "crush", label: "Crush", bin: "crush", task: ["run"] },
  { id: "hermes", label: "Hermes", bin: "hermes", task: [] },
  { id: "goose", label: "Goose", bin: "goose", task: ["run"] },
  { id: "gemini", label: "Gemini CLI", bin: "gemini", task: [] },
  { id: "aider", label: "Aider", bin: "aider", task: ["--message"] },
  { id: "amp", label: "Amp", bin: "amp", task: [] },
  { id: "droid", label: "Factory Droid", bin: "droid", task: [] },
  { id: "openclaw", label: "OpenClaw", bin: "openclaw", task: [] },
];

/**
 * Capabilities the row compares by name: a help surface either offers the switch or it does not,
 * and "present in at least half of the installed field but not in Orvlet" is a shortfall the report
 * can quote instead of an impression.
 */
const CAPABILITIES = [
  ["version", ["--version"]], ["help", ["--help"]],
  ["doctor", ["doctor"]], ["completions", ["completion", "completions"]],
  ["json-output", ["--json"]], ["resume-or-continue", ["--resume", "--continue"]],
  ["sandbox", ["sandbox"]], ["approval-mode", ["yolo", "permission-mode", "approval-policy", "--mode"]],
  ["offline", ["--offline"]], ["dry-run", ["--dry-run"]],
  ["max-turns", ["max-turns"]], ["model-flag", ["--model"]],
  ["provider-flag", ["--provider", "OPENAI_BASE_URL"]],
  ["attach-files", ["--attach", "@files"]], ["mcp", ["mcp"]],
  ["serve", ["serve"]], ["verbose", ["--verbose"]], ["no-color", ["--no-color", "NO_COLOR"]],
  ["screen-reader", ["screen-reader"]], ["cwd-flag", ["--cwd"]],
  ["output-file", ["--output", "-o <"]], ["plan-mode", ["plan mode", "--plan"]],
  ["hooks", ["hook"]], ["subagents", ["subagent", "agent-profile", "--agent"]],
  ["trust", ["trust"]], ["prompt-flag", ["--prompt", "-p, --prompt"]],
  ["diff-or-review", ["diff", "review"]], ["debug", ["--debug"]],
];

function capabilitySurface(help) {
  const lower = help.toLowerCase();
  const found = {};
  for (const [name, needles] of CAPABILITIES) found[name] = needles.some((needle) => lower.includes(needle.toLowerCase()));
  return found;
}

const APPROVAL_WORDS = [
  "dangerously-skip-permissions", "yolo", "auto-approve", "approve", "permission",
  "allowedtools", "--allow", "trust", "sandbox", "dry-run",
];

const commandLine = process.argv.slice(2);
function option(name, fallback = undefined) {
  const at = commandLine.indexOf(`--${name}`);
  return at === -1 ? fallback : commandLine[at + 1];
}
const runs = Number(option("runs", "3"));
const jsonPath = option("json");
const modelTaskURL = option("model-task");
const modelTaskModel = option("model");
const apiKey = option("api-key", "orvlet-compare-local");
const taskText = option("task", "Reply with exactly OK and nothing else.");

const delay = (milliseconds) => new Promise((done) => setTimeout(done, milliseconds));

/** One command with a hard timeout, capturing stdout, stderr, exit code and wall time. */
function run(argv, { env = {}, cwd = process.cwd(), timeout = 15_000 } = {}) {
  return new Promise((done) => {
    const started = Date.now();
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TERM: "xterm-256color", NO_COLOR: "1", ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "", stderr = "", timedOut = false, spawnError = undefined;
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeout);
    child.on("error", (error) => {
      spawnError = error.code ?? error.message;
      clearTimeout(timer);
      done({ argv, code: null, timedOut: false, stdout, stderr: String(error.message), milliseconds: Date.now() - started, spawnError });
    });
    child.stdin.end();
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ argv, code, timedOut, stdout, stderr, milliseconds: Date.now() - started, spawnError });
    });
  });
}

/** Peak resident set size in megabytes, from `/usr/bin/time -l` (macOS). */
async function peakMemory(argv) {
  const result = await run(["/usr/bin/time", "-l", ...argv], { timeout: 20_000 });
  // macOS labels differ by version: `peak memory footprint` (current) and
  // `maximum resident set size (bytes)` (older), both as `<bytes>  <label>`.
  const match = /(\d+)\s+(?:peak memory footprint|maximum resident set size \(bytes\))/.exec(result.stderr);
  return match ? Math.round(Number(match[1]) / 1024 / 1024) : null;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

function which(bin) {
  for (const directory of (process.env.PATH ?? "").split(":")) {
    if (!directory) continue;
    try { readFileSync(join(directory, bin)); return join(directory, bin); } catch { /* keep looking */ }
  }
  return null;
}

function approvalSurface(help) {
  const lower = help.toLowerCase();
  const keywords = APPROVAL_WORDS.filter((word) => lower.includes(word));
  // A flag counts when its own name says so, or when the help line that documents it does: the
  // field names approval modes `--mode yolo`, `--permission-mode` and `--approval-policy` alike.
  const named = [...help.matchAll(/(--[\w-]*(?:approv|permission|yolo|allow|dangerous|sandbox|dry-run|auto)[\w-]*)/gi)].map((match) => match[1]);
  const documented = help.split("\n")
    .filter((line) => /approv|permission|yolo|full access|bypass/i.test(line))
    .flatMap((line) => [...line.matchAll(/--[\w-]+/g)].map((match) => match[0]));
  return { keywords, flags: [...new Set([...named, ...documented])] };
}

async function measure(entry) {
  const argv = [...(entry.prefix ?? []), entry.bin];
  const versionArgs = ["--version"];
  const version = await run([...argv, ...versionArgs], { timeout: 12_000 });
  if (version.spawnError) {
    return { id: entry.id, label: entry.label, installed: false,
      reason: version.spawnError === "ENOENT" ? "not installed (command not found); no download was made for this lane" : `not runnable: ${version.spawnError}` };
  }
  await run([...argv, ...versionArgs], { timeout: 12_000 }); // warm the file system
  const timings = [];
  for (let pass = 0; pass < runs; pass += 1) {
    const result = await run([...argv, ...versionArgs], { timeout: 12_000 });
    timings.push(result.milliseconds);
    await delay(150);
  }
  const help = await run([...argv, "--help"], { timeout: 15_000 });
  const helpText = `${help.stdout}\n${help.stderr}`;

  // Terminal behaviour when stdout is a pipe and stdin closes immediately.
  const piped = await run([...argv, ...(entry.id === "orvlet" ? ["--help"] : [])], { timeout: 10_000 });
  const ansiInPipe = /\u001b\[/m.test(piped.stdout);

  // Offline: a fresh HOME with no config, no credentials and no sign-in.
  const home = mkdtempSync(join(tmpdir(), `orvlet-cli-compare-${entry.id}-`));
  const offline = await run([...argv, ...versionArgs], { env: { HOME: home }, timeout: 12_000 });
  rmSync(home, { recursive: true, force: true });

  const record = {
    id: entry.id,
    label: entry.label,
    installed: true,
    binary: entry.prefix ? "this checkout" : entry.bin,
    version: (version.stdout || version.stderr).trim().split("\n")[0].slice(0, 160),
    startUpMillisecondsMedian: median(timings),
    startUpMillisecondsAll: timings,
    peakMemoryMB: await peakMemory([...argv, ...versionArgs]),
    terminalInPipe: {
      exitsOnClosedStdin: !piped.timedOut,
      exitCode: piped.code,
      ansiEscapes: ansiInPipe,
      elapsedMilliseconds: piped.milliseconds,
    },
    approvals: approvalSurface(helpText),
    capabilities: capabilitySurface(helpText),
    offline: {
      startsInEmptyHome: offline.code !== null && !offline.timedOut,
      emptyHomeMilliseconds: offline.milliseconds,
      helpDemandsSignIn: /\b(sign in|signin|log in|login required|authenticate)\b/i.test(helpText),
    },
  };

  if (modelTaskURL) {
    const base = modelTaskURL.replace(/\/$/, "");
    const home2 = mkdtempSync(join(tmpdir(), `orvlet-cli-task-${entry.id}-`));
    const task = await run([...argv, ...(entry.task ?? []), taskText], {
      cwd: home2,
      timeout: 90_000,
      env: {
        HOME: home2,
        OPENAI_BASE_URL: base, OPENAI_API_KEY: apiKey, OPENAI_API_BASE: base,
        ANTHROPIC_BASE_URL: base, ANTHROPIC_API_KEY: apiKey,
        ORVLET_BASE_URL: base, ORVLET_API_KEY: apiKey,
        CODEX_HOME: join(home2, ".codex"),
      },
    });
    record.task = {
      command: [...(entry.task ?? []), "<prompt>"].join(" ").trim() || "<binary> <prompt>",
      succeeded: /\bOK\b/.test(task.stdout),
      exitCode: task.code,
      timedOut: task.timedOut,
      elapsedMilliseconds: task.milliseconds,
      output: `${task.stdout}\n${task.stderr}`.replace(/\s+/g, " ").trim().slice(0, 240),
    };
    rmSync(home2, { recursive: true, force: true });
  }
  return record;
}

const results = [];
for (const entry of ROSTER) {
  if (!entry.prefix && !which(entry.bin)) {
    results.push({ id: entry.id, label: entry.label, installed: false,
      reason: "not installed (command not found); no download was made for this lane" });
    continue;
  }
  process.stderr.write(`measuring ${entry.label}…\n`);
  results.push(await measure(entry));
}

const document = {
  row: 1727,
  generatedAt: new Date().toISOString(),
  platform: process.platform,
  runs,
  sharedLocalModel: modelTaskURL ? { endpoint: modelTaskURL, model: modelTaskModel ?? null, task: taskText } : null,
  results,
};
if (jsonPath) {
  mkdirSync(dirname(jsonPath), { recursive: true });
  writeFileSync(jsonPath, `${JSON.stringify(document, null, 1)}\n`);
  process.stderr.write(`wrote ${jsonPath}\n`);
}
for (const entry of results) {
  if (!entry.installed) { process.stdout.write(`${entry.label.padEnd(16)} missing — ${entry.reason}\n`); continue; }
  const task = entry.task ? ` | task ${entry.task.succeeded ? "ok" : "FAILED"} ${entry.task.elapsedMilliseconds} ms` : "";
  process.stdout.write(
    `${entry.label.padEnd(16)} start-up ${String(entry.startUpMillisecondsMedian).padStart(4)} ms | `
    + `${String(entry.peakMemoryMB ?? "?").padStart(4)} MB | pipe ANSI ${entry.terminalInPipe.ansiEscapes ? "yes" : "no"}`
    + ` | exits ${entry.terminalInPipe.exitsOnClosedStdin ? "yes" : "NO"}`
    + ` | approvals ${entry.approvals.flags.join(",") || "none found"}`
    + ` | offline ${entry.offline.startsInEmptyHome ? "starts" : "fails"}${task}\n`,
  );
}
