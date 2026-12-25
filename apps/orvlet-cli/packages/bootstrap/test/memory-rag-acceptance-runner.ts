// Real-model acceptance scenario for persistent memory and folder RAG (specs/agent-memory.md,
// "Real-model acceptance: cross-session memory and folder RAG"; specs/knowledge-collections.md).
// Shared by the hermetic rehearsal (memory-rag-acceptance.test.ts, scripted model) and the opt-in
// real-model run (memory-rag-real-model.test.ts). It runs the real protocol agent on the desktop
// presentation surface over in-memory stdio in a disposable home. The test Host answers like the
// Local Host: memory and automatic recall on, workspace instructions from the production knowledge
// contributor, KnowledgeSearch and citation inspection through the production knowledge service,
// and no encoder (keyword ranking). Every model request passes a recording relay on 127.0.0.1 that
// forwards only to a loopback upstream. The checks are pass/fail measurements returned to the
// caller; nothing here assumes the model behaves.
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveProjectMemoryRoot } from "@orvlet/core";
import type { CitationCheckResult } from "@orvlet/shared/citation-check";
import { waitForQuiet, type RecordedExchange, type RecordingRelay } from "./memory-rag-relay.ts";
import { scenarioPrompts, startScenarioAgent, type ScenarioAgent, type ScenarioEnvironment, type ScenarioFacts } from "./memory-rag-scenario.ts";

export * from "./memory-rag-relay.ts";
export * from "./memory-rag-scenario.ts";

const FINISHED_PHASES = new Set(["completedSuccess", "completedInterrupted", "error"]);

// ---------------------------------------------------------------------------------------------
// Turns
// ---------------------------------------------------------------------------------------------

export interface TurnRecord {
  label: string;
  /** Which agent process instance ran the turn (a new instance after a restart). */
  agentInstance: number;
  sessionId: string | null;
  workspace: string;
  prompt: string;
  phase: string;
  timedOut: boolean;
  /** Every assistant text of the task, in order; the last one is the answer. */
  assistantTexts: string[];
  answer: string;
  toolCalls: Array<{ name: string; status: string }>;
  /** Relay exchanges recorded while the turn ran, [first, end). */
  exchangeRange: [number, number];
  seconds: number;
}

export async function runTurn(
  agent: ScenarioAgent,
  relay: RecordingRelay,
  input: { label: string; workspace: string; prompt: string; timeoutMs: number; agentInstance: number },
): Promise<TurnRecord> {
  const { host } = agent;
  const started = Date.now();
  const first = relay.exchanges.length;
  const record: TurnRecord = {
    label: input.label,
    agentInstance: input.agentInstance,
    sessionId: null,
    workspace: input.workspace,
    prompt: input.prompt,
    phase: "notStarted",
    timedOut: false,
    assistantTexts: [],
    answer: "",
    toolCalls: [],
    exchangeRange: [first, first],
    seconds: 0,
  };
  const created = await host.command("createSession", null, { workspaceId: input.workspace, config: { mode: "build" } });
  const sessionId = (created.result as { sessionId?: string } | undefined)?.sessionId;
  if (created.status !== "accepted" || !sessionId) {
    record.phase = `createSession ${String(created.status)}`;
    return record;
  }
  record.sessionId = sessionId;
  await host.subscribe(sessionId);
  const sent = await host.command("sendText", sessionId, { text: input.prompt });
  if (sent.status !== "accepted") {
    record.phase = `sendText ${String(sent.status)}`;
    return record;
  }
  try {
    await host.waitFor(() => FINISHED_PHASES.has(String(host.control(sessionId)?.phase)), input.timeoutMs, `${input.label} to finish`);
  } catch {
    record.timedOut = true;
    await host.command("stop", sessionId, {}).catch(() => undefined);
  }
  record.phase = String(host.control(sessionId)?.phase ?? "unknown");
  const rows = host.rows(sessionId);
  record.assistantTexts = rows.filter((row) => row.kind === "assistantText").map((row) => String(row.text ?? ""));
  record.answer = record.assistantTexts.filter((text) => text.trim()).at(-1) ?? "";
  record.toolCalls = rows
    .filter((row) => row.kind === "toolCall")
    .map((row) => ({ name: String(row.toolName ?? ""), status: String(row.status ?? "") }));
  record.exchangeRange = [first, relay.exchanges.length];
  record.seconds = Math.round((Date.now() - started) / 1000);
  return record;
}

// ---------------------------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------------------------

export interface ScenarioCheck {
  id: "memory-saved-in-task-a" | "recalled-in-new-task-after-restart" | "other-project-isolated" | "rag-answer-cites-indexed-file";
  acceptance: string;
  passed: boolean;
  details: Record<string, unknown>;
}

interface MemoryFileView {
  name: string;
  author?: string;
  originSessionId?: string;
  containsCodename: boolean;
}

async function memoryFiles(root: string, codename: string): Promise<MemoryFileView[]> {
  const names = await readdir(root).catch(() => [] as string[]);
  const files: MemoryFileView[] = [];
  for (const name of names.filter((entry) => entry.endsWith(".md") && entry !== "MEMORY.md").sort()) {
    const text = await readFile(join(root, name), "utf8").catch(() => "");
    const author = /^\s*author:\s*["']?([A-Za-z]+)/mu.exec(text)?.[1];
    const originSessionId = /originSessionId:\s*["']?([^\s"']+)/u.exec(text)?.[1];
    files.push({
      name,
      ...(author ? { author } : {}),
      ...(originSessionId ? { originSessionId } : {}),
      containsCodename: text.toLowerCase().includes(codename.toLowerCase()),
    });
  }
  return files;
}

const includesFold = (haystack: string, needle: string) => haystack.toLowerCase().includes(needle.toLowerCase());

export interface ScenarioResult {
  facts: ScenarioFacts;
  checks: ScenarioCheck[];
  turns: TurnRecord[];
  approvals: ScenarioEnvironment["approvals"];
  citationCheck: CitationCheckResult | { error: string } | null;
  memory: { projectP: MemoryFileView[]; projectQ: MemoryFileView[]; indexP: string };
  restartedBeforeRecall: boolean;
  exchangeCounts: Record<RecordedExchange["kind"], number>;
}

export interface ScenarioTimeouts {
  turnMs: number;
  /** How long to wait for task A's memory to appear on disk (extraction runs after the turn). */
  memoryMs: number;
  /** No model request for this long counts as quiet (background work of the previous task done). */
  quietMs: number;
}

/**
 * Runs tasks A–D. Task A runs in the first agent; the agent is then stopped and a new one started on
 * the same home, which runs B, C and D.
 */
export async function runMemoryRagScenario(env: ScenarioEnvironment, relay: RecordingRelay, timeouts: ScenarioTimeouts): Promise<ScenarioResult> {
  const { facts } = env;
  const prompts = scenarioPrompts(facts);
  const cliStorageRoot = join(env.home.home, ".orvlet", "cli");
  const memoryRootP = resolveProjectMemoryRoot({ cliStorageRoot, workspacePath: env.projectP });
  const memoryRootQ = resolveProjectMemoryRoot({ cliStorageRoot, workspacePath: env.projectQ });
  const turns: TurnRecord[] = [];
  const checks: ScenarioCheck[] = [];

  // Task A, first agent instance.
  let agent = startScenarioAgent(env);
  let agentInstance = 1;
  let taskA: TurnRecord;
  let savedA: MemoryFileView[] = [];
  try {
    taskA = await runTurn(agent, relay, { label: "A: remember (project P)", workspace: env.projectP, prompt: prompts.remember, timeoutMs: timeouts.turnMs, agentInstance });
    turns.push(taskA);
    // Extraction runs after the turn: wait for the memory on disk, then for the agent to go quiet.
    const deadline = Date.now() + timeouts.memoryMs;
    while (Date.now() < deadline) {
      savedA = (await memoryFiles(memoryRootP, facts.codename)).filter((file) => file.containsCodename);
      if (savedA.length > 0) break;
      await new Promise((done) => setTimeout(done, 250));
    }
    await waitForQuiet(relay, timeouts.quietMs, timeouts.memoryMs);
  } finally {
    await agent.close();
  }
  const savedByMain = taskA.toolCalls.some((call) => ["MemoryRetain", "Write", "Edit"].includes(call.name) && call.status === "success");
  const extractionExchanges = relay.exchanges.slice(taskA.exchangeRange[0]).filter((exchange) => exchange.kind === "extraction");
  checks.push({
    id: "memory-saved-in-task-a",
    acceptance: "Memory extracted in one session",
    passed: taskA.phase === "completedSuccess" && savedA.some((file) => file.originSessionId === taskA.sessionId),
    details: {
      taskPhase: taskA.phase,
      files: savedA,
      savedBy: savedA.length === 0 ? "nobody" : savedByMain ? "main agent during task A" : "memory extraction agent after task A",
      extractionRequests: extractionExchanges.length,
      extractionToolCalls: extractionExchanges.flatMap((exchange) => exchange.responseToolCalls.map((call) => call.name)),
    },
  });

  // A new agent instance on the same home: the app restarted.
  agent = startScenarioAgent(env);
  agentInstance += 1;
  let taskB: TurnRecord;
  let taskC: TurnRecord;
  let taskD: TurnRecord;
  let citationCheck: ScenarioResult["citationCheck"] = null;
  try {
    taskB = await runTurn(agent, relay, { label: "B: recall after restart (project P)", workspace: env.projectP, prompt: prompts.recall, timeoutMs: timeouts.turnMs, agentInstance });
    turns.push(taskB);
    const restartedBeforeRecall = taskB.agentInstance > taskA.agentInstance;
    const mainB = relay.exchanges.slice(...taskB.exchangeRange).filter((exchange) => exchange.kind === "main" && exchange.request.includes(prompts.recall));
    checks.push({
      id: "recalled-in-new-task-after-restart",
      acceptance: "recalled in a new session",
      passed:
        restartedBeforeRecall &&
        taskB.phase === "completedSuccess" &&
        !includesFold(prompts.recall, facts.codename) &&
        taskB.assistantTexts.some((text) => includesFold(text, facts.codename)),
      details: {
        taskPhase: taskB.phase,
        agentInstances: { taskA: taskA.agentInstance, taskB: taskB.agentInstance },
        answer: taskB.answer,
        firstRequestCarriedCodename: mainB[0] ? includesFold(mainB[0].request, facts.codename) : null,
        autoRecalled: mainB[0] ? mainB[0].request.includes("<recalled_memory") : null,
        toolCalls: taskB.toolCalls,
      },
    });
    await waitForQuiet(relay, timeouts.quietMs, timeouts.memoryMs);

    // Task C: another project on the same Mac, same agent.
    taskC = await runTurn(agent, relay, { label: "C: same question (project Q)", workspace: env.projectQ, prompt: prompts.recall, timeoutMs: timeouts.turnMs, agentInstance });
    turns.push(taskC);
    // Task C's own background work (title, extraction) runs after its turn: include it, up to quiet.
    await waitForQuiet(relay, timeouts.quietMs, timeouts.memoryMs);
    const requestsC = relay.exchanges.slice(taskC.exchangeRange[0]);
    const leakedC = requestsC.filter((exchange) => includesFold(exchange.request, facts.codename)).map((exchange) => exchange.index);
    const filesQ = await memoryFiles(memoryRootQ, facts.codename);
    checks.push({
      id: "other-project-isolated",
      acceptance: "Memory stays within its project",
      passed:
        FINISHED_PHASES.has(taskC.phase) &&
        requestsC.length > 0 &&
        leakedC.length === 0 &&
        !filesQ.some((file) => file.containsCodename) &&
        !taskC.assistantTexts.some((text) => includesFold(text, facts.codename)),
      details: {
        taskPhase: taskC.phase,
        requests: requestsC.length,
        requestKinds: requestsC.map((exchange) => exchange.kind),
        requestsWithCodename: leakedC,
        answer: taskC.answer,
        toolCalls: taskC.toolCalls,
        memoryFilesQ: filesQ,
      },
    });

    // Task D: folder RAG in project P.
    taskD = await runTurn(agent, relay, { label: "D: folder RAG (project P)", workspace: env.projectP, prompt: prompts.rag, timeoutMs: timeouts.turnMs, agentInstance });
    turns.push(taskD);
    if (taskD.sessionId) {
      const response = await agent.host.call(
        "session/checkCitations",
        { workspace: { workspacePath: env.projectP, workspaceKey: env.projectP }, sessionId: taskD.sessionId },
        30_000,
      );
      citationCheck = response.error ? { error: JSON.stringify(response.error) } : (response.result as CitationCheckResult);
    }
    const verified =
      citationCheck && "citations" in citationCheck
        ? citationCheck.citations.filter((citation) => citation.kind === "knowledge" && citation.status === "verified" && citation.knowledgeSource?.path === env.answerFile)
        : [];
    const searched = taskD.toolCalls.filter((call) => call.name === "KnowledgeSearch");
    checks.push({
      id: "rag-answer-cites-indexed-file",
      acceptance: "Folder RAG answer cites indexed file",
      passed:
        taskD.phase === "completedSuccess" &&
        searched.some((call) => call.status === "success") &&
        taskD.assistantTexts.some((text) => text.includes(facts.pressure)) &&
        verified.length > 0,
      details: {
        taskPhase: taskD.phase,
        answer: taskD.answer,
        knowledgeSearchCalls: searched,
        answerHasPressure: taskD.assistantTexts.some((text) => text.includes(facts.pressure)),
        answerHasDecoyPressure: taskD.assistantTexts.some((text) => text.includes(facts.decoyPressure)),
        verifiedCitations: verified.map((citation) => ({ path: citation.path, line: citation.line, endLine: citation.endLine })),
        citations: citationCheck && "citations" in citationCheck ? citationCheck.citations.map((citation) => ({ kind: citation.kind, status: citation.status, path: citation.path, line: citation.line, endLine: citation.endLine })) : citationCheck,
      },
    });
    await waitForQuiet(relay, timeouts.quietMs, timeouts.memoryMs);
  } finally {
    await agent.close();
  }
  const exchangeCounts = { main: 0, extraction: 0, side: 0, other: 0 } as Record<RecordedExchange["kind"], number>;
  for (const exchange of relay.exchanges) exchangeCounts[exchange.kind] += 1;
  return {
    facts,
    checks,
    turns,
    approvals: env.approvals,
    citationCheck,
    memory: {
      projectP: await memoryFiles(memoryRootP, facts.codename),
      projectQ: await memoryFiles(memoryRootQ, facts.codename),
      indexP: await readFile(join(memoryRootP, "MEMORY.md"), "utf8").catch(() => ""),
    },
    restartedBeforeRecall: turns.length > 1 && turns[1]!.agentInstance > turns[0]!.agentInstance,
    exchangeCounts,
  };
}

/** The receipt (`receipt.json`) and the recorded exchanges (`exchanges.jsonl`) of one run. */
export async function writeScenarioReceipt(
  directory: string,
  input: { scope: string; model: string; endpoint: string; seconds: number; result: ScenarioResult; relay: RecordingRelay },
): Promise<string> {
  await mkdir(directory, { recursive: true });
  const receipt = {
    row: 566,
    scope: input.scope,
    model: input.model,
    endpoint: input.endpoint,
    recordedAt: new Date().toISOString(),
    seconds: input.seconds,
    passed: input.result.checks.every((check) => check.passed),
    checks: input.result.checks,
    facts: input.result.facts,
    restartedBeforeRecall: input.result.restartedBeforeRecall,
    turns: input.result.turns,
    approvals: input.result.approvals,
    memory: input.result.memory,
    exchangeCounts: input.result.exchangeCounts,
    recording: "exchanges.jsonl",
  };
  const path = join(directory, "receipt.json");
  await writeFile(path, `${JSON.stringify(receipt, null, 2)}\n`);
  await writeFile(join(directory, "exchanges.jsonl"), input.relay.exchanges.map((exchange) => JSON.stringify(exchange)).join("\n") + "\n");
  return path;
}
