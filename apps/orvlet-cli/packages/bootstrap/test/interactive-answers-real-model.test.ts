// Run with (opt-in; a REAL model answers every corpus case, takes minutes):
//   Orvlet Engine with a cached model (nothing is downloaded):
//     ORVLET_ENGINE_TEST_MODEL_HOME=<home with the cached model> [ORVLET_ENGINE_EXECUTABLE=<orvlet-engine>]
//     [ORVLET_ENGINE_TEST_MODELS_DIRECTORY=<a models folder, as the desktop's Models setting; ids start with orvlet/>]
//     [ORVLET_INTERACTIVE_ANSWERS_MODEL=mlx-community/Qwen3-8B-4bit]
//   or an OpenAI-compatible server already running on a loopback address (Ollama, LM Studio,
//   llama-server, the Apple Foundation helper):
//     ORVLET_INTERACTIVE_ANSWERS_BASE_URL=http://127.0.0.1:11434/v1 ORVLET_INTERACTIVE_ANSWERS_MODEL=<model id>
//     [ORVLET_INTERACTIVE_ANSWERS_API_KEY=<that local server's key>]
//   Optional: ORVLET_INTERACTIVE_ANSWERS_PROMPT_PROFILE=full|compact (default: automatic),
//   ORVLET_INTERACTIVE_ANSWERS_CONTEXT_WINDOW=<tokens>, ORVLET_INTERACTIVE_ANSWERS_CASE_TIMEOUT_SECONDS=600,
//   ORVLET_INTERACTIVE_ANSWERS_RECEIPT=<receipt.json>,
//   ORVLET_INTERACTIVE_ANSWERS_CORPUS=linked-whatif (row 1471's four linked what-if cases) or kinds (row 1464's
//   seven component kinds) or tools (composable answer tools and timers, specs/answer-tools.md;
//   default: the main corpus)
//   pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/interactive-answers-real-model.test.ts
// specs/intelligent-answers.md, "Real-model qualification": the real desktop agent answers the
// corpus through a loopback relay; authoring and automatic selection are reported as separate lanes.
// The run must be determinate (every case answered or timed out, scoring controls correct, every
// answer read back after a restart); whether the model qualifies is the measured result, never
// assumed. Non-loopback endpoints are refused.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { startOrvletEngineProcess } from "../../../../../packages/desktop/src/main/orvletEngineProcess.ts";
import {
  buildQualificationReceipt,
  isLoopbackHost,
  runQualificationCase,
  scorePersistedQualificationRuns,
  startQualificationAgent,
  startQualificationRelay,
  type QualificationCaseRun,
} from "./interactive-answers-qualification-runner.ts";
import {
  INTERACTIVE_ANSWER_KINDS_CASES,
  INTERACTIVE_ANSWER_KINDS_VERSION,
  INTERACTIVE_ANSWER_LINKED_WHATIF_CASES,
  INTERACTIVE_ANSWER_LINKED_WHATIF_VERSION,
  INTERACTIVE_ANSWER_QUALIFICATION_CASES,
  INTERACTIVE_ANSWER_QUALIFICATION_VERSION,
  INTERACTIVE_ANSWER_TOOLS_CASES,
  INTERACTIVE_ANSWER_TOOLS_VERSION,
} from "../../../../../packages/ui/src/visualization/interactiveAnswerQualification.ts";

const env = process.env;
const repo = resolve(import.meta.dirname, "../../../../..");
const engineHome = env.ORVLET_ENGINE_TEST_MODEL_HOME;
const modelsDirectory = env.ORVLET_ENGINE_TEST_MODELS_DIRECTORY;
const engineExecutable =
  env.ORVLET_ENGINE_EXECUTABLE ?? join(repo, "packages/desktop/native/orvlet-engine/.build/release/orvlet-engine");
const baseUrl = env.ORVLET_INTERACTIVE_ANSWERS_BASE_URL;
const requestedModel = env.ORVLET_INTERACTIVE_ANSWERS_MODEL ?? (baseUrl ? undefined : "mlx-community/Qwen3-8B-4bit");
const profile = env.ORVLET_INTERACTIVE_ANSWERS_PROMPT_PROFILE;
const contextWindow = env.ORVLET_INTERACTIVE_ANSWERS_CONTEXT_WINDOW ? Number(env.ORVLET_INTERACTIVE_ANSWERS_CONTEXT_WINDOW) : undefined;
const caseTimeoutMs = Number(env.ORVLET_INTERACTIVE_ANSWERS_CASE_TIMEOUT_SECONDS ?? 600) * 1000;
const corpusName = env.ORVLET_INTERACTIVE_ANSWERS_CORPUS ?? "main";
const corpus =
  corpusName === "linked-whatif"
    ? { name: corpusName, cases: INTERACTIVE_ANSWER_LINKED_WHATIF_CASES, version: INTERACTIVE_ANSWER_LINKED_WHATIF_VERSION }
    : corpusName === "kinds"
      ? { name: corpusName, cases: INTERACTIVE_ANSWER_KINDS_CASES, version: INTERACTIVE_ANSWER_KINDS_VERSION }
      : corpusName === "tools"
        ? { name: corpusName, cases: INTERACTIVE_ANSWER_TOOLS_CASES, version: INTERACTIVE_ANSWER_TOOLS_VERSION }
        : { name: "main", cases: INTERACTIVE_ANSWER_QUALIFICATION_CASES, version: INTERACTIVE_ANSWER_QUALIFICATION_VERSION };
// ORVLET_INTERACTIVE_ANSWERS_CASES=<id,id> answers only those cases, so a slow local model fits the
// machine's 30-minute lane; the receipt then covers only them and no lane verdict is complete.
const selectedCases = env.ORVLET_INTERACTIVE_ANSWERS_CASES?.split(",").map((id) => id.trim()).filter(Boolean);
const CASES = selectedCases?.length ? corpus.cases.filter((entry) => selectedCases.includes(entry.id)) : corpus.cases;

function skipReason(): string | false {
  if (!["main", "linked-whatif", "kinds", "tools"].includes(corpusName)) return "the corpus must be main, linked-whatif, kinds or tools";
  if (profile !== undefined && profile !== "full" && profile !== "compact") return "the prompt profile must be full or compact";
  if (contextWindow !== undefined && !(Number.isInteger(contextWindow) && contextWindow > 0)) return "the context window must be a positive integer";
  if (baseUrl) return requestedModel ? false : "set ORVLET_INTERACTIVE_ANSWERS_MODEL to the server's model id";
  if (!engineHome) return "set ORVLET_ENGINE_TEST_MODEL_HOME or ORVLET_INTERACTIVE_ANSWERS_BASE_URL";
  return existsSync(engineExecutable) ? false : `no engine at ${engineExecutable}`;
}

test(`a real model answers the interactive answer qualification corpus`, { skip: skipReason(), timeout: 4 * 60 * 60_000 }, async (t) => {
  const teardown: Array<() => Promise<unknown>> = [];
  t.after(async () => {
    for (const step of teardown.reverse()) await step().catch(() => undefined);
  });
  let upstream: URL;
  let token: string | undefined;
  let model: string;
  let endpoint: string;
  if (baseUrl) {
    upstream = new URL(baseUrl);
    assert.ok(isLoopbackHost(upstream.hostname), "Only a server on this Mac's loopback address is qualified here.");
    token = env.ORVLET_INTERACTIVE_ANSWERS_API_KEY || undefined;
    model = requestedModel!;
    endpoint = "existing loopback OpenAI-compatible server";
  } else {
    const state = await mkdtemp(join(tmpdir(), "orvlet-interactive-answers-real-"));
    teardown.push(() => rm(state, { recursive: true, force: true }));
    token = randomBytes(32).toString("hex");
    const engine = await startOrvletEngineProcess({
      executablePath: engineExecutable,
      token,
      engineOptions: {
        home: engineHome!,
        stateDirectory: state,
        promptReuse: true,
        idleUnloadSeconds: 0,
        ...(modelsDirectory ? { modelsDirectory } : {}),
      },
      logger: { info() {}, warn() {} },
      startTimeoutMs: 30_000,
    });
    teardown.push(() => engine.stop());
    const models = (await engine.request("listModels")) as { id: string }[];
    const found = models.find((candidate) => candidate.id === requestedModel || candidate.id.startsWith(`${requestedModel}/`))?.id;
    assert.ok(found, `cached model ${requestedModel} is required; nothing is downloaded`);
    // A large model (27B, about 22 GB) takes longer than the default 30 s request deadline to load.
    await engine.request("load", { model: found }, { timeoutMs: 600_000 });
    upstream = new URL(`http://127.0.0.1:${engine.port}/v1`);
    model = found;
    endpoint = "orvlet-engine (native MLX), loopback";
  }
  const relay = await startQualificationRelay(upstream, token);
  teardown.push(() => relay.close());
  const modelProperties = {
    ...(profile ? { promptProfile: profile } : {}),
    ...(contextWindow ? { contextWindow } : {}),
  };
  const agent = await startQualificationAgent({
    relayPort: relay.port,
    modelId: model,
    ...(Object.keys(modelProperties).length ? { modelProperties } : {}),
  });
  teardown.push(() => agent.close());

  const started = Date.now();
  const runs: QualificationCaseRun[] = [];
  for (const testCase of CASES) {
    const run = await runQualificationCase(agent, testCase, caseTimeoutMs);
    runs.push(run);
    t.diagnostic(`${run.caseId}: ${run.unanswered ?? "answered"}`);
  }
  // Scores come from the conversations read back by a restarted agent, not from the live stream.
  await scorePersistedQualificationRuns(agent, runs);
  for (const run of runs) t.diagnostic(`${run.caseId}: ${run.score.passed ? "passed" : `failed — ${run.score.reasons.join(" ")}`}`);
  const receipt = buildQualificationReceipt({
    scope: "Real model through the real desktop protocol agent, loopback relay, disposable home; approvals denied.",
    model,
    endpoint,
    promptProfileSetting: profile ?? "auto",
    relay,
    runs,
    seconds: Math.round((Date.now() - started) / 1000),
    corpus,
  });
  t.diagnostic(JSON.stringify(receipt.summary));
  if (env.ORVLET_INTERACTIVE_ANSWERS_RECEIPT) {
    await writeFile(env.ORVLET_INTERACTIVE_ANSWERS_RECEIPT, `${JSON.stringify(receipt, null, 2)}\n`);
  }

  // Determinate run: the scoring controls hold, the guidance reached the model and every case either
  // finished, was stopped at a question, or timed out. Lane verdicts are measurements, not asserted.
  for (const control of receipt.controls) assert.equal(control.passed, control.expectedToPass, control.name);
  assert.ok(receipt.modelRequests >= CASES.length, "the agent's model calls reached the model");
  assert.ok(receipt.desktopGuidanceSent.length > 0 && !receipt.desktopGuidanceSent.includes("none"), JSON.stringify(receipt.desktopGuidanceSent));
  for (const run of runs) {
    const determinate = run.timedOut || run.questions.length > 0 || run.phase === "completedSuccess";
    assert.ok(determinate, `${run.caseId} ended as ${run.phase}: ${run.score.reasons.join(" ")}`);
    // Every started case was read back in full by the restarted agent.
    if (run.sessionId) assert.equal(run.readBack, "complete", run.caseId);
  }
});
