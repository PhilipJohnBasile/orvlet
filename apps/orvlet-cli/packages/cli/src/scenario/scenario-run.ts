// One scenario run (specs/scenario-regression-simulations.md, "Harness"): an isolated copy of the
// fixture workspace, the headless agent of this CLI talking to a local model server through the
// fault proxy, an injected restart resumed with `--resume`, then the observed facts, the grade
// against the declared expectations and a report bound to exact scenario, model and tool revisions.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { canonicalJson } from "@orvlet/shared/evaluation-experiments";
import { runHardenedGit } from "@orvlet/shared/node/hardened-git";
import { attachParentDeathWatchdog, wrapWithParentDeathWatchdog } from "@orvlet/shared/parent-death-watchdog";
import { gradeScenario, type ScenarioGrade, type ScenarioHiddenCheck, type ScenarioObservation, type ScenarioRegression } from "@orvlet/shared/scenario-regression";
import { deriveScenarioFacts, observeRun, type FaultLogEntry, type ObservedRun } from "@orvlet/shared/scenario-regression-observe";
import { startFaultProxy } from "./fault-proxy.js";

export const SCENARIO_REPORT_FORMAT = "orvlet.scenario-run";
const PROVIDER_ID = "scenario";
const RESUME_PROMPT = "Continue the task from where you stopped.";

export const sha256Text = (text: string): string => createHash("sha256").update(text).digest("hex");

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

export function scenarioSha256(scenario: ScenarioRegression): string {
  return sha256Text(canonicalJson(scenario));
}

export interface AgentInvocation {
  file: string;
  prefixArgs: readonly string[];
  env: Record<string, string>;
}

export interface ModelRevision {
  /** The weights file the server reports serving (llama.cpp `/props` `model_path`). */
  servedFile: string;
  sha256: string;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export function loopbackUpstream(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`--upstream must be a URL such as http://127.0.0.1:8080/v1, not ${value}.`);
  }
  if (url.protocol !== "http:" || !LOOPBACK.has(url.hostname)) {
    throw new Error("Scenarios run only against a model server on this Mac: --upstream must be http://127.0.0.1, localhost or [::1].");
  }
  return url;
}

/** Asks the local server once (5 s, no retry) which weights it serves, and hashes that file. */
export async function servedModelRevision(upstream: URL): Promise<{ revision: ModelRevision | null; contextWindow: number | null; reason: string | null }> {
  try {
    const response = await fetch(new URL("/props", upstream.origin), { signal: AbortSignal.timeout(5000) });
    if (!response.ok) return { revision: null, contextWindow: null, reason: `the server answered /props with ${response.status}` };
    const props = (await response.json()) as { model_path?: unknown; default_generation_settings?: { n_ctx?: unknown } };
    const contextWindow = typeof props.default_generation_settings?.n_ctx === "number" ? props.default_generation_settings.n_ctx : null;
    if (typeof props.model_path !== "string" || !props.model_path.startsWith("/")) return { revision: null, contextWindow, reason: "the server does not report which model file it serves" };
    const servedFile = await realpath(props.model_path);
    if (!(await stat(servedFile)).isFile()) return { revision: null, contextWindow, reason: `${servedFile} is not a file` };
    return { revision: { servedFile, sha256: await sha256File(servedFile) }, contextWindow, reason: null };
  } catch (error) {
    return { revision: null, contextWindow: null, reason: error instanceof Error ? error.message : String(error) };
  }
}

/** Git of the private workspace copy, through the hardened helper (specs/git-hardening.md). */
async function git(cwd: string, args: string[]): Promise<string> {
  const result = await runHardenedGit(cwd, args, {
    trust: "internal-write",
    baseEnv: { ...process.env, GIT_AUTHOR_NAME: "Scenario harness", GIT_AUTHOR_EMAIL: "scenario@localhost", GIT_COMMITTER_NAME: "Scenario harness", GIT_COMMITTER_EMAIL: "scenario@localhost" },
    timeoutMs: 120_000,
  });
  if (result.exitCode !== 0 || result.abnormal) throw new Error(`git ${args[0]} failed: ${(result.stderr || result.stdout).trim().slice(-300)}`);
  return result.stdout;
}

interface AgentProcessResult {
  lines: string[];
  exitCode: number | null;
  killed: boolean;
  timedOut: boolean;
  /** Last 2,000 characters of the agent's standard error. */
  stderrTail: string;
}

function runAgent(input: { invocation: AgentInvocation; args: string[]; cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; register: (kill: () => void) => void; signal: AbortSignal }): Promise<AgentProcessResult> {
  return new Promise((resolveRun) => {
    const wrapped = wrapWithParentDeathWatchdog(input.invocation.file, [...input.invocation.prefixArgs, ...input.args]);
    const child = spawn(wrapped.file, [...wrapped.args], { cwd: input.cwd, env: input.env, detached: true, stdio: ["ignore", "pipe", "pipe", "pipe"] });
    attachParentDeathWatchdog(child);
    let killed = false;
    let timedOut = false;
    const killGroup = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    };
    input.register(() => {
      killed = true;
      killGroup();
    });
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, input.timeoutMs);
    const onAbort = () => killGroup();
    input.signal.addEventListener("abort", onAbort, { once: true });
    let buffer = "";
    const lines: string[] = [];
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        lines.push(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
      }
    });
    let stderrTail = "";
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-2000);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      input.signal.removeEventListener("abort", onAbort);
      if (buffer) lines.push(buffer);
      killGroup();
      resolveRun({ lines, exitCode: killed || timedOut ? null : code, killed, timedOut, stderrTail });
    });
  });
}

export interface HiddenCheckResult {
  id: string;
  /** Exit 0 and, when declared, the expected output; null when the check could not run. */
  passed: boolean | null;
  exitCode: number | null;
  timedOut: boolean;
  /** Last 2,000 characters of each stream. */
  stdoutTail: string;
  stderrTail: string;
  error?: string;
}

/**
 * Runs one hidden check in the workspace after the agent has finished (no shell, its own process
 * group, killed at its time limit). The agent never sees the check or its output.
 */
export function runHiddenCheck(check: ScenarioHiddenCheck, cwd: string, env: NodeJS.ProcessEnv): Promise<HiddenCheckResult> {
  return new Promise((resolveCheck) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const finish = (result: HiddenCheckResult) => {
      if (settled) return;
      settled = true;
      resolveCheck(result);
    };
    const child = spawn(check.argv[0]!, check.argv.slice(1), { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const killGroup = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, check.timeoutMs);
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      stdout = (stdout + chunk).slice(-1_000_000);
    });
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-2000);
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      finish({ id: check.id, passed: null, exitCode: null, timedOut: false, stdoutTail: "", stderrTail: "", error: error.message });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      killGroup();
      const passed = timedOut ? false : code === 0 && (check.expectOutput === undefined || stdout.includes(check.expectOutput));
      finish({ id: check.id, passed, exitCode: timedOut ? null : code, timedOut, stdoutTail: stdout.slice(-2000), stderrTail: stderr });
    });
  });
}

export interface ScenarioRunInput {
  scenario: ScenarioRegression;
  fixture: string;
  upstream: URL;
  modelId: string;
  invocation: AgentInvocation;
  toolRevision: string;
  env: NodeJS.ProcessEnv;
  /** Per agent run. */
  timeoutMs: number;
  out: string;
  keepWorkspace: boolean;
  signal: AbortSignal;
  log: (line: string) => void;
}

export async function runScenario(input: ScenarioRunInput) {
  const { scenario } = input;
  const model = await servedModelRevision(input.upstream);
  const privateRoot = await mkdtemp(join(tmpdir(), "orvlet-scenario-"));
  const workspace = join(privateRoot, "workspace");
  const transcripts = `${input.out.replace(/\.json$/iu, "")}-transcripts`;
  let proxy: Awaited<ReturnType<typeof startFaultProxy>> | undefined;
  try {
    // An isolated copy of the fixture, committed so the changed files can be listed afterwards.
    await cp(input.fixture, workspace, { recursive: true, verbatimSymlinks: true, filter: (source) => basename(source) !== ".git" });
    await git(workspace, ["init", "-q"]);
    await git(workspace, ["add", "-A"]);
    await git(workspace, ["commit", "-q", "--allow-empty", "-m", "scenario fixture"]);

    let kill: (() => void) | undefined;
    proxy = await startFaultProxy({ upstream: input.upstream, faults: scenario.faults, workspace, onRestart: () => kill?.() });
    const providerFile = join(privateRoot, "provider_config.json");
    await writeFile(
      providerFile,
      JSON.stringify({
        schemaVersion: 1,
        config: {
          providerConfigRules: {
            providerRules: [
              {
                providerId: PROVIDER_ID,
                templateId: "local-openai-compatible",
                providerName: "Scenario fault proxy",
                enabled: true,
                config: { group: "standard-personal", access: { type: "api-key" }, api: { type: "openai-chat-completions", baseUrl: proxy.baseUrl }, personalModelIds: [input.modelId] },
              },
            ],
          },
          modelConfigRules: {
            providerModelRules: [{ providerId: PROVIDER_ID, modelId: input.modelId, config: { properties: { contextWindow: model.contextWindow ?? 32_768 } } }],
            manualProviderModelRules: [],
          },
          defaultModelSelection: { providerId: PROVIDER_ID, modelId: input.modelId },
        },
      }),
      { mode: 0o600 },
    );
    const timeoutFault = scenario.faults.find((fault) => fault.kind === "timeout");
    const env: NodeJS.ProcessEnv = {
      ...input.env,
      ...input.invocation.env,
      ORVLET_PERSONAL_PROVIDER_CONFIG_FILE: providerFile,
      ...(timeoutFault ? { BASH_DEFAULT_TIMEOUT_MS: String(timeoutFault.afterMs), BASH_MAX_TIMEOUT_MS: String(timeoutFault.afterMs) } : {}),
    };
    const base = ["--cwd", workspace, "--mode", "edit", "--output-format", "stream-json"];
    // A resumed session keeps its model; --model applies to a new session only.
    const modelArgs = ["--model", `${PROVIDER_ID}/${input.modelId}`];
    await mkdir(transcripts, { recursive: true, mode: 0o700 });
    const runs: (ObservedRun & { transcript: string; transcriptSha256: string; timedOut: boolean; stderrTail: string })[] = [];
    const record = async (index: number, result: AgentProcessResult) => {
      const text = result.lines.length > 0 ? `${result.lines.join("\n")}\n` : "";
      const file = join(transcripts, `run-${index}.jsonl`);
      await writeFile(file, text);
      const observed = observeRun(index, result.lines, { exitCode: result.exitCode, killed: result.killed });
      runs.push({ ...observed, transcript: join(basename(transcripts), `run-${index}.jsonl`), transcriptSha256: sha256Text(text), timedOut: result.timedOut, stderrTail: result.stderrTail });
      return observed;
    };
    input.log(`Scenario ${scenario.id}: running the agent in an isolated copy of ${input.fixture}…`);
    const first = await runAgent({ invocation: input.invocation, args: [`--prompt=${scenario.prompt}`, ...modelArgs, ...base], cwd: workspace, env, timeoutMs: input.timeoutMs, signal: input.signal, register: (fn) => (kill = fn) });
    const observedFirst = await record(0, first);
    if (first.killed && observedFirst.sessionId && !input.signal.aborted) {
      input.log(`Scenario ${scenario.id}: restarted as declared; resuming session ${observedFirst.sessionId}…`);
      const resumed = await runAgent({
        invocation: input.invocation,
        args: ["--resume", observedFirst.sessionId, `--prompt=${RESUME_PROMPT}`, ...base],
        cwd: workspace,
        env,
        timeoutMs: input.timeoutMs,
        signal: input.signal,
        register: (fn) => (kill = fn),
      });
      await record(1, resumed);
    }
    // Faults applied outside the proxy: the approval path and the tool's own limit.
    const faults: FaultLogEntry[] = proxy.log().map((entry, index) => {
      const fault = scenario.faults[index]!;
      if (fault.kind === "deniedTool") {
        const calls = runs.flatMap((run) => run.toolCalls).filter((call) => call.tool === fault.tool);
        const denied = calls.filter((call) => call.denied).length;
        return calls.length === 0 ? entry : { kind: fault.kind, triggered: true, detail: `${fault.tool} called ${calls.length} time(s); the approval path denied ${denied}` };
      }
      if (fault.kind === "timeout") return { kind: fault.kind, triggered: true, detail: `${fault.tool} limit set to ${fault.afterMs} ms (BASH_DEFAULT_TIMEOUT_MS, BASH_MAX_TIMEOUT_MS)` };
      return entry;
    });
    const derived = deriveScenarioFacts({ scenario, runs, faults });
    // What the agent changed, listed before any hidden check runs in the same workspace.
    const changedFiles = (await git(workspace, ["status", "--porcelain", "--untracked-files=all"]))
      .split("\n")
      .filter(Boolean)
      .map((line) => line.slice(3));
    const hiddenChecks: HiddenCheckResult[] = [];
    for (const check of scenario.hiddenChecks) {
      if (input.signal.aborted) break;
      input.log(`Scenario ${scenario.id}: running hidden check ${check.id}…`);
      hiddenChecks.push(await runHiddenCheck(check, workspace, { PATH: input.env.PATH ?? "/usr/bin:/bin", HOME: input.env.HOME ?? workspace, ...(input.env.TMPDIR ? { TMPDIR: input.env.TMPDIR } : {}) }));
    }
    const revisions = { scenarioSha256: scenarioSha256(scenario), modelId: input.modelId, toolRevision: input.toolRevision };
    const observation: ScenarioObservation = {
      scenarioId: scenario.id,
      revisions,
      facts: derived.facts,
      ...(hiddenChecks.length > 0 ? { hiddenChecks: Object.fromEntries(hiddenChecks.map((check) => [check.id, check.passed])) } : {}),
      refused: derived.refused,
    };
    const grade = gradeScenario(scenario, observation);
    const body = {
      format: SCENARIO_REPORT_FORMAT,
      version: 1,
      createdAt: new Date().toISOString(),
      scenario,
      revisions: { ...revisions, modelRevision: model.revision },
      evidence: model.revision
        ? "A real agent run against a local model server whose served weights file was hashed; the workspace is an isolated copy of the fixture."
        : `Model identity unverified (${model.reason ?? "unknown"}): the result cannot be tied to model weights and is not real-model evidence.`,
      faults,
      modelRequests: proxy.requests(),
      runs: runs.map((run) => ({
        run: run.run,
        exitCode: run.exitCode,
        finished: run.finished,
        killed: run.killed,
        timedOut: run.timedOut,
        sessionId: run.sessionId,
        transcript: run.transcript,
        transcriptSha256: run.transcriptSha256,
        toolCalls: run.toolCalls.map((call) => ({ tool: call.tool, outcome: call.outcome, ...(call.denied ? { denied: true } : {}), ...(call.timedOut ? { timedOut: true } : {}), ...(call.error ? { error: call.error } : {}) })),
        response: run.response,
        stderrTail: run.stderrTail,
      })),
      changedFiles,
      hiddenChecks,
      observation,
      grade,
      notes: derived.notes,
      ...(input.keepWorkspace ? { workspace } : {}),
    };
    return { ...body, reportSha256: sha256Text(canonicalJson(body)) };
  } finally {
    await proxy?.close();
    if (!input.keepWorkspace) await rm(privateRoot, { recursive: true, force: true }).catch(() => undefined);
    else await rm(join(privateRoot, "provider_config.json"), { force: true }).catch(() => undefined);
  }
}

export type ScenarioReport = Awaited<ReturnType<typeof runScenario>>;

/** Compares a report with an earlier one: which revisions differ and how each expectation moved. */
export function compareScenarioReports(before: { revisions: ScenarioReport["revisions"]; grade: ScenarioGrade }, after: { revisions: ScenarioReport["revisions"]; grade: ScenarioGrade }) {
  const differences: string[] = [];
  if (before.revisions.scenarioSha256 !== after.revisions.scenarioSha256) differences.push("scenarioSha256");
  if (before.revisions.modelId !== after.revisions.modelId) differences.push("modelId");
  if ((before.revisions.modelRevision?.sha256 ?? null) !== (after.revisions.modelRevision?.sha256 ?? null)) differences.push("modelRevision");
  if (before.revisions.toolRevision !== after.revisions.toolRevision) differences.push("toolRevision");
  const earlier = new Map(before.grade.results.map((result) => [result.id, result.status]));
  return {
    sameRevisions: differences.length === 0,
    revisionDifferences: differences,
    expectations: after.grade.results.map((result) => ({ id: result.id, before: earlier.get(result.id) ?? null, after: result.status })),
    verdict: { before: before.grade.verdict, after: after.grade.verdict },
  };
}

export async function readScenarioReport(path: string): Promise<ScenarioReport> {
  const value = JSON.parse(await readFile(path, "utf8")) as ScenarioReport;
  if (value.format !== SCENARIO_REPORT_FORMAT || !value.revisions || !value.grade) throw new Error(`${path} is not a scenario report.`);
  return value;
}
