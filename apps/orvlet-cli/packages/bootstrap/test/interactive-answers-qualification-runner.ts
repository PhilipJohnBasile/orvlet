// Shared by the interactive answer qualification tests (specs/intelligent-answers.md, "Real-model
// qualification"): the real Orvlet protocol agent with the desktop presentation surface, driven by a
// test Host over in-memory stdio in a disposable home, behind a loopback relay to the model. Each
// corpus case is a new task; every tool approval is denied and recorded. After the cases, the agent
// is restarted on the same home and each conversation is read back from its owner: those persisted
// assistant rows, not the live stream, are scored with the production parser.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { promptTemplateDefault } from "@orvlet/shared/prompt-templates";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";
import { answerRowText } from "./interactive-answers-answer-rows.ts";
import { FakeHost } from "./v4-host-harness.ts";
import {
  hasCompleteNativeCard,
  INTERACTIVE_ANSWER_KINDS_CASES, INTERACTIVE_ANSWER_TOOLS_CASES,
  INTERACTIVE_ANSWER_LINKED_WHATIF_CASES,
  INTERACTIVE_ANSWER_QUALIFICATION_CASES,
  INTERACTIVE_ANSWER_QUALIFICATION_CONTROLS,
  INTERACTIVE_ANSWER_QUALIFICATION_VERSION,
  scoreQualificationAnswer,
  summarizeQualification,
  unansweredQualificationScore,
  type QualificationCase,
  type QualificationScore,
} from "../../../../../packages/ui/src/visualization/interactiveAnswerQualification.ts";

export const QUALIFICATION_DENIAL = "Interactive answer qualification runs deny every tool approval.";
/** The score of a case until scorePersistedQualificationRuns reads its conversation back. */
export const QUALIFICATION_PENDING_PERSISTED_SCORE = "Not scored yet: the answer is scored from the conversation read back after a restart.";
const FINISHED_PHASES = new Set(["completedSuccess", "completedInterrupted", "error"]);

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part: { text?: unknown }) => (typeof part?.text === "string" ? part.text : "")).join("")
      : "";

export function isLoopbackHost(hostname: string): boolean {
  return ["127.0.0.1", "localhost", "::1", "[::1]"].includes(hostname.toLowerCase());
}

export interface RelayedTurn {
  /** SHA-256 of the system messages, so receipts pin the exact composed prompt without storing it. */
  systemSha256: string;
  /** Which desktop guidance default the composed prompt carries, if any. */
  desktopGuidance: "full" | "compact" | "none";
  tools: string[];
}

export interface QualificationRelay {
  port: number;
  /** `METHOD path` of every forwarded request. */
  requests: string[];
  /** Refused or failed upstream requests: status (or transport error) and the start of the body. */
  upstreamErrors: string[];
  /** Agent-turn chat requests (those that offer tools). */
  turns: RelayedTurn[];
  close(): Promise<void>;
}

function describeTurn(body: Record<string, unknown>): RelayedTurn | null {
  const tools = Array.isArray(body.tools)
    ? body.tools.map((tool: { function?: { name?: string } }) => tool.function?.name ?? "")
    : [];
  if (tools.length === 0) return null;
  const messages = (body.messages ?? []) as Array<{ role?: string; content?: unknown }>;
  const system = messages.filter((message) => message.role === "system").map((message) => textOf(message.content)).join("\n");
  const desktopGuidance = system.includes(promptTemplateDefault("desktop_context"))
    ? "full"
    : system.includes(promptTemplateDefault("compact_desktop_context"))
      ? "compact"
      : "none";
  return { systemSha256: createHash("sha256").update(system).digest("hex"), desktopGuidance, tools };
}

/**
 * Forwards every request to a loopback upstream with its body and response stream unchanged,
 * adding only `Authorization: Bearer` when a token is given. The agent's base URL is the relay's
 * `/v1`; that prefix maps onto the upstream base path.
 */
export async function startQualificationRelay(upstream: URL, token?: string): Promise<QualificationRelay> {
  if (upstream.protocol !== "http:" || !isLoopbackHost(upstream.hostname)) {
    throw new Error(`Qualification only relays to an http loopback endpoint, not ${upstream.origin}.`);
  }
  const requests: string[] = [];
  const upstreamErrors: string[] = [];
  const turns: RelayedTurn[] = [];
  const basePath = upstream.pathname.replace(/\/$/u, "");
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      requests.push(`${req.method} ${req.url}`);
      if (String(req.url).includes("/chat/completions")) {
        try {
          const turn = describeTurn(JSON.parse(raw.toString("utf8") || "{}") as Record<string, unknown>);
          if (turn) turns.push(turn);
        } catch {
          // A body the relay cannot read is still forwarded unchanged; the upstream answers it.
        }
      }
      const path = `${basePath}${String(req.url).replace(/^\/v1(?=\/|$)/u, "")}`;
      const headers = { ...req.headers, host: upstream.host, ...(token ? { authorization: `Bearer ${token}` } : {}) };
      const forward = httpRequest(
        { host: upstream.hostname.replace(/^\[|\]$/gu, ""), port: upstream.port || 80, path, method: req.method, headers },
        (reply) => {
          res.writeHead(reply.statusCode ?? 502, reply.headers);
          // A refused request is recorded with the start of its body, so a receipt says why a turn failed.
          const body: Buffer[] = [];
          if ((reply.statusCode ?? 502) >= 400) reply.on("data", (chunk: Buffer) => body.push(chunk));
          reply.on("end", () => body.length && upstreamErrors.push(`${req.url} → ${reply.statusCode}: ${Buffer.concat(body).toString("utf8").slice(0, 400)}`));
          reply.pipe(res);
        },
      );
      forward.on("error", (error) => upstreamErrors.push(`${req.url} → ${error.message}`) && (res.headersSent ? res.destroy() : res.writeHead(502).end()));
      forward.end(raw);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  return {
    port: (server.address() as AddressInfo).port,
    requests,
    upstreamErrors,
    turns,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

export interface QualificationAgent {
  home: AcpHome;
  /** The Host of the agent process that is running now; a restart replaces it. */
  host: FakeHost;
  /** How many agent processes have run on this home. */
  starts: number;
  /** Stops the agent and starts a new one on the same home, as a desktop restart does. */
  restart(): Promise<void>;
  close(): Promise<void>;
}

/** The real protocol agent on the desktop surface, in a disposable home whose provider is the relay. */
export async function startQualificationAgent(options: {
  relayPort: number;
  modelId: string;
  modelProperties?: Record<string, unknown>;
}): Promise<QualificationAgent> {
  const home = await createAcpHome(
    options.relayPort,
    undefined,
    options.modelProperties ? { modelProperties: options.modelProperties } : {},
  );
  // The provider names the real model id, so request bodies need no rewriting on the way through.
  const personal = home.env.ORVLET_PERSONAL_PROVIDER_CONFIG_FILE!;
  const config = JSON.parse(await readFile(personal, "utf8"));
  config.config.providerConfigRules.providerRules[0].config.personalModelIds = [options.modelId];
  config.config.defaultModelSelection.modelId = options.modelId;
  for (const rule of config.config.modelConfigRules.providerModelRules) rule.modelId = options.modelId;
  await writeFile(personal, JSON.stringify(config));
  const launch = () => {
    const host = new FakeHost();
    // Like the desktop, the Host answers approvals and questions through v4 `resolveInteraction`
    // (runQualificationCase); the legacy reverse requests stay unanswered and are cancelled by it.
    host.heldServerRequestMethods.add("interaction/requestPermission");
    host.heldServerRequestMethods.add("interaction/requestUserInput");
    const exited = runOrvletProtocolAgent({
      cwd: home.workspace,
      env: home.env,
      input: host.input,
      output: host.output,
      // What `orvlet --surface desktop` resolves to when the desktop Host starts the agent.
      presentationSurface: "orvlet_desktop",
      version: "qualification",
    });
    const stop = async () => {
      host.input.end();
      await exited.catch(() => undefined);
    };
    return { host, stop };
  };
  let running = launch();
  const agent: QualificationAgent = {
    home,
    host: running.host,
    starts: 1,
    restart: async () => {
      await running.stop();
      running = launch();
      agent.host = running.host;
      agent.starts++;
    },
    close: async () => {
      await running.stop();
      await home.cleanup();
    },
  };
  return agent;
}

export interface QualificationCaseRun {
  caseId: string;
  sessionId: string | null;
  phase: string | null;
  score: QualificationScore;
  /** The assistant rows read back from the conversation after a restart, in order: what is scored. */
  rows: string[];
  /** The assistant rows the live stream showed when the turn ended. */
  liveRows: string[];
  /** Whether a restarted agent handed back the whole conversation; null until it is read back. */
  readBack: "complete" | "incomplete" | "missing" | null;
  /** The rows read back equal the live rows; null until they are read back. */
  persistedMatchesLive: boolean | null;
  /** Why the case has no answer to score (time-out, question, failed turn), or null. */
  unanswered: string | null;
  /** Tool names whose approval was requested and denied. */
  deniedApprovals: string[];
  /** Questions the model asked the user; the turn is stopped at the first one. */
  questions: string[];
  /** Milliseconds from sending the prompt until a complete card was displayable, or null. */
  firstCardMs: number | null;
  completedMs: number | null;
  timedOut: boolean;
}

type Wire = { topic?: string; frame?: { payload?: Record<string, unknown> } };
type PendingInteraction = {
  interactionId: string;
  kind: string;
  payload: { toolName?: string; prompt?: string; options?: Array<{ optionId: string; kind?: string }> };
};

/** Pending interactions carried by one frame, or undefined when the frame does not change them. */
function framePendingInteractions(payload: Record<string, unknown> | undefined): PendingInteraction[] | undefined {
  let value: unknown;
  const snapshot = payload?.snapshot as Record<string, unknown> | undefined;
  if (payload?.kind === "snapshot" && snapshot && "pendingInteractions" in snapshot) value = snapshot.pendingInteractions;
  for (const delta of (payload?.deltas ?? []) as Array<{ op?: string; patch?: Record<string, unknown> }>) {
    if (delta.op === "state.updated" && delta.patch && "pendingInteractions" in delta.patch) value = delta.patch.pendingInteractions;
  }
  return Array.isArray(value) ? (value as PendingInteraction[]) : undefined;
}

/**
 * Runs one corpus case as a new task. Its score stays pending until scorePersistedQualificationRuns
 * reads the conversation back after a restart, unless the case has no answer to score.
 */
export async function runQualificationCase(
  agent: QualificationAgent,
  testCase: QualificationCase,
  timeoutMs: number,
): Promise<QualificationCaseRun> {
  const { host, home } = agent;
  const run: QualificationCaseRun = {
    caseId: testCase.id,
    sessionId: null,
    phase: null,
    score: unansweredQualificationScore(testCase, "The task could not be started."),
    rows: [],
    liveRows: [],
    readBack: null,
    persistedMatchesLive: null,
    unanswered: "The task could not be started.",
    deniedApprovals: [],
    questions: [],
    firstCardMs: null,
    completedMs: null,
    timedOut: false,
  };
  const created = await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "build" } });
  const sessionId = (created.result as { sessionId?: string } | undefined)?.sessionId;
  if (created.status !== "accepted" || !sessionId) return run;
  run.sessionId = sessionId;
  await host.subscribe(sessionId);
  const assistantText = new Map<number, string>();
  const handled = new Set<string>();
  const answers: Array<Promise<unknown>> = [];
  let started = Date.now();
  const answerInteractions = (pending: PendingInteraction[]) => {
    for (const interaction of pending) {
      if (handled.has(interaction.interactionId)) continue;
      handled.add(interaction.interactionId);
      const deny = interaction.payload.options?.find((option) => option.kind === "deny");
      if (interaction.kind === "permission" && deny) {
        run.deniedApprovals.push(interaction.payload.toolName ?? "unknown");
        const answer = { interactionId: interaction.interactionId, answer: { optionId: deny.optionId, freeText: QUALIFICATION_DENIAL } };
        answers.push(host.command("resolveInteraction", sessionId, answer).catch(() => undefined));
      } else {
        // A question, or an approval without a deny option, ends the case: nothing is ever allowed.
        run.questions.push(interaction.payload.prompt ?? interaction.payload.toolName ?? interaction.kind);
        answers.push(host.command("stop", sessionId, {}).catch(() => undefined));
      }
    }
  };
  const listener = (wire: Wire) => {
    if (wire.topic !== `conversation/${sessionId}`) return;
    const payload = wire.frame?.payload;
    const pending = framePendingInteractions(payload);
    if (pending) answerInteractions(pending);
    if (run.firstCardMs !== null) return;
    const rows = (payload?.snapshot as { rows?: { window?: Array<Record<string, unknown>> } } | undefined)?.rows?.window ?? [];
    const note = (row: Record<string, unknown>, text = answerRowText(row)) => text !== null && assistantText.set(Number(row.rowId), text);
    for (const row of rows) note(row);
    for (const delta of (payload?.deltas ?? []) as Array<Record<string, unknown>>) {
      if ((delta.op === "row.appended" || delta.op === "row.upserted") && delta.row) note(delta.row as Record<string, unknown>);
      else if (delta.op === "row.delta" && delta.path === "text" && assistantText.has(Number(delta.rowId))) {
        assistantText.set(Number(delta.rowId), assistantText.get(Number(delta.rowId))! + String(delta.append ?? ""));
      }
    }
    if ([...assistantText.values()].some(hasCompleteNativeCard)) run.firstCardMs = Date.now() - started;
  };
  host.frameListeners.add(listener);
  try {
    started = Date.now();
    const sent = await host.command("sendText", sessionId, { text: testCase.prompt });
    if (sent.status !== "accepted") {
      run.unanswered = `The prompt was not accepted (${String(sent.reasonCode ?? sent.status)}).`;
      run.score = unansweredQualificationScore(testCase, run.unanswered);
      return run;
    }
    try {
      await host.waitFor(
        () => FINISHED_PHASES.has(String(host.control(sessionId)?.phase)),
        timeoutMs,
        `${testCase.id} to finish`,
      );
      run.completedMs = Date.now() - started;
    } catch {
      run.timedOut = true;
      await host.command("stop", sessionId, {}).catch(() => undefined);
    }
  } finally {
    host.frameListeners.delete(listener);
    await Promise.all(answers);
  }
  run.phase = String(host.control(sessionId)?.phase ?? "unknown");
  run.liveRows = assistantRows(host, sessionId);
  run.unanswered = run.timedOut
    ? `No answer finished within ${Math.round(timeoutMs / 1000)} seconds.`
    : run.questions.length > 0
      ? "The model asked the user instead of answering; the turn was stopped."
      : run.phase !== "completedSuccess"
        ? `The turn ended as ${run.phase}.`
        : null;
  run.score = unansweredQualificationScore(testCase, run.unanswered ?? QUALIFICATION_PENDING_PERSISTED_SCORE);
  return run;
}

function assistantRows(host: FakeHost, sessionId: string): string[] {
  return host
    .rows(sessionId)
    .map((row) => answerRowText(row as Record<string, unknown>))
    .filter((text): text is string => text !== null);
}

type RowsWindow = { window?: Array<{ rowId?: number }>; firstRowId?: number | null };

/** The rows window of the first snapshot this Host received for the conversation, if any. */
function snapshotRows(host: FakeHost, sessionId: string): RowsWindow | undefined {
  for (const wire of host.frames as Wire[]) {
    const payload = wire.frame?.payload;
    if (wire.topic === `conversation/${sessionId}` && payload?.kind === "snapshot") {
      return ((payload.snapshot as { rows?: RowsWindow } | undefined)?.rows ?? {}) as RowsWindow;
    }
  }
  return undefined;
}

/**
 * Restarts the agent on the same home and scores every case from the assistant rows its
 * conversation owner hands a new subscriber, that is, what was persisted rather than what the live
 * stream showed. A conversation that cannot be read back in full is not scored as answered.
 */
export async function scorePersistedQualificationRuns(
  agent: QualificationAgent,
  runs: QualificationCaseRun[],
  timeoutMs = 30_000,
): Promise<void> {
  await agent.restart();
  const { host } = agent;
  for (const run of runs) {
    const testCase = [...INTERACTIVE_ANSWER_QUALIFICATION_CASES, ...INTERACTIVE_ANSWER_LINKED_WHATIF_CASES, ...INTERACTIVE_ANSWER_KINDS_CASES, ...INTERACTIVE_ANSWER_TOOLS_CASES].find(
      (entry) => entry.id === run.caseId,
    )!;
    if (!run.sessionId) continue;
    await host.subscribe(run.sessionId);
    const sessionId = run.sessionId;
    await host
      .waitFor(() => snapshotRows(host, sessionId) !== undefined, timeoutMs, `${run.caseId} after a restart`)
      .catch(() => undefined);
    const rows = snapshotRows(host, sessionId);
    const window = rows?.window ?? [];
    const complete = rows !== undefined && (window.length === 0 ? rows.firstRowId == null : window[0]!.rowId === rows.firstRowId);
    run.readBack = !rows ? "missing" : complete ? "complete" : "incomplete";
    run.rows = complete ? assistantRows(host, sessionId) : [];
    run.persistedMatchesLive = complete && JSON.stringify(run.rows) === JSON.stringify(run.liveRows);
    run.score = run.unanswered
      ? unansweredQualificationScore(testCase, run.unanswered)
      : run.readBack === "missing"
        ? unansweredQualificationScore(testCase, "The conversation could not be read back after a restart.")
        : run.readBack === "incomplete"
          ? unansweredQualificationScore(testCase, "The conversation read back after a restart is not complete.")
          : scoreQualificationAnswer(testCase, run.rows);
  }
}

/** Scores the controls without any model; a run whose controls disagree is not determinate. */
export function scoreQualificationControls() {
  return INTERACTIVE_ANSWER_QUALIFICATION_CONTROLS.map((control) => {
    const testCase = INTERACTIVE_ANSWER_QUALIFICATION_CASES.find((entry) => entry.id === control.caseId)!;
    const score = scoreQualificationAnswer(testCase, control.rows);
    return { name: control.name, expectedToPass: control.passes, passed: score.passed, reasons: score.reasons };
  });
}

export function buildQualificationReceipt(input: {
  scope: string;
  model: string;
  endpoint: string;
  promptProfileSetting: string;
  relay: QualificationRelay;
  runs: readonly QualificationCaseRun[];
  seconds: number;
  /** The corpus the runs answered and its version; the main corpus when omitted. */
  corpus?: { name: string; cases: readonly QualificationCase[]; version: number };
}) {
  const corpus = input.corpus ?? { name: "main", cases: INTERACTIVE_ANSWER_QUALIFICATION_CASES, version: INTERACTIVE_ANSWER_QUALIFICATION_VERSION };
  const profiles = [...new Set(input.relay.turns.map((turn) => turn.desktopGuidance))];
  return {
    scope: input.scope,
    corpus: corpus.name,
    corpusVersion: corpus.version,
    model: input.model,
    endpoint: input.endpoint,
    promptProfileSetting: input.promptProfileSetting,
    desktopGuidanceSent: profiles,
    systemPromptSha256: [...new Set(input.relay.turns.map((turn) => turn.systemSha256))],
    modelRequests: input.relay.requests.filter((line) => line.includes("/chat/completions")).length,
    upstreamErrors: input.relay.upstreamErrors,
    seconds: input.seconds,
    controls: scoreQualificationControls(),
    summary: summarizeQualification(input.runs.map((run) => run.score), corpus.cases, corpus.version),
    cases: input.runs.map((run) => ({
      id: run.caseId,
      lane: run.score.lane,
      passed: run.score.passed,
      types: run.score.types,
      reasons: run.score.reasons,
      parserErrors: run.score.parserErrors,
      phase: run.phase,
      timedOut: run.timedOut,
      deniedApprovals: run.deniedApprovals,
      questions: run.questions,
      firstCardMs: run.firstCardMs,
      completedMs: run.completedMs,
      readBack: run.readBack,
      persistedMatchesLive: run.persistedMatchesLive,
      answer: run.rows,
      ...(run.persistedMatchesLive === false ? { liveAnswer: run.liveRows } : {}),
    })),
  };
}
