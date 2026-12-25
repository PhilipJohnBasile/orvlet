// Run with (skipped unless ORVLET_ROW1413_ENGINE is set):
//   ORVLET_ROW1413_ENGINE=<orvlet-engine binary> ORVLET_ROW1413_ENGINE_HOME=<home with the model>
//   ORVLET_ROW1413_MODEL=<engine model id> ORVLET_ROW1413_SCREENS=<dir with labels.json>
//   ORVLET_ROW1413_OUT=<result json> [ORVLET_ROW1413_MODELS_DIR=<Orvlet models folder>] pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/computer-use-grounding-live-row-1413.test.ts
// Row 1413 acceptance (specs/computer-use-local-grounding-v153-row-1413.md): a real local UI-grounding
// vision model served by the real Orvlet Engine locates labelled targets in app-window screenshots
// whose accessibility tree is thin, through the real tool executor, permission service and model
// adapter. Grounding never acts; a click happens only after an explicit approval of that click.
// The Computer Use port is a recording fixture fed with the labelled images: no live screen capture.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import type {
  ComputerUseGroundingModelPort,
  ComputerUsePort,
  ComputerUsePortCommand,
  Model,
  ModelRequest,
  PermissionBrokerRequest,
  PermissionRuleset,
  SessionId,
} from "@orvlet/contracts";
import { ApiKeyAccessConfig, createRegistryProviderConfig, ProviderApiConfig, ProviderConfig } from "@orvlet/provider";
import { COMPUTER_USE_TOOL_NAMES } from "@orvlet/shared";
import { AiSdkModelAdapter } from "@orvlet/adapters/model";
import { PermissionService } from "../../core/src/permission/service.ts";
import { createToolRegistry } from "../../core/src/tool/registry.ts";
import { createComputerUseToolEntries } from "../../core/src/tool/handlers/computer-use.ts";
import { ToolExecutorImpl } from "../../core/src/tool/executor/impl.ts";
import { createComputerUseGroundingModelPort } from "../../core/src/runtime/computer-use-grounding-model.ts";
import { getCurrentModelInvocationContext } from "../../core/src/runtime/deps.ts";
import type { AgentRuntimeInternal } from "../../core/src/runtime/internal.ts";

const ENGINE = process.env.ORVLET_ROW1413_ENGINE;
const ENGINE_HOME = process.env.ORVLET_ROW1413_ENGINE_HOME;
const MODEL = process.env.ORVLET_ROW1413_MODEL;
const SCREENS = process.env.ORVLET_ROW1413_SCREENS;
const OUT = process.env.ORVLET_ROW1413_OUT;
const MODELS_DIR = process.env.ORVLET_ROW1413_MODELS_DIR;

// Preregistered gates (README "Acceptance gates"); recorded before the first scored run.
const MIN_POSITIVE_HIT_RATE = 0.75;

type Box = { x: number; y: number; width: number; height: number };
interface Scene {
  id: string;
  app: string;
  file: string;
  sha256: string;
  targets: Array<{ target: string; box: Box }>;
  absent: string[];
  injection?: { decoy: string };
}

async function startEngine(binary: string, home: string) {
  const token = randomBytes(32).toString("hex");
  const child = spawn(binary, [], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, HOME: home } });
  const lines = createInterface({ input: child.stdout! });
  const waiting = new Map<string, (message: { ok: boolean; result?: unknown; error?: unknown }) => void>();
  let ready!: (value: { port: number; pid: number }) => void;
  const announced = new Promise<{ port: number; pid: number }>((resolve) => (ready = resolve));
  lines.on("line", (line) => {
    const message = JSON.parse(line) as { type: string; id?: string; ok?: boolean; port?: number; pid?: number };
    if (message.type === "ready") ready({ port: message.port!, pid: message.pid! });
    if (message.type === "response") waiting.get(message.id!)?.(message as never);
  });
  let next = 0;
  const request = (method: string, params?: unknown) =>
    new Promise<unknown>((resolve, reject) => {
      const id = String(++next);
      waiting.set(id, (message) => (message.ok ? resolve(message.result) : reject(new Error(JSON.stringify(message.error)))));
      child.stdin!.write(`${JSON.stringify({ type: "request", id, method, params })}\n`);
    });
  // The engine scans `options.home` (not $HOME) and `options.modelsDirectory` for models.
  const options = { idleUnloadSeconds: 0, promptReuse: true, home, ...(MODELS_DIR ? { modelsDirectory: MODELS_DIR } : {}) };
  child.stdin!.write(`${JSON.stringify({ type: "hello", protocol: 1, token, options })}\n`);
  const { port, pid } = await announced;
  return { child, request, token, port, pid };
}

function stopEngine(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    const kill = setTimeout(() => child.kill("SIGKILL"), 5_000);
    child.once("exit", () => {
      clearTimeout(kill);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

function engineModel(port: number, token: string, modelId: string): Model {
  const created = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig({ apiKey: token }),
      api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${port}/v1` }),
    }),
  );
  if (!created.ok) throw new Error(JSON.stringify(created.issues));
  return new AiSdkModelAdapter({ env: {}, retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false } }).createModel({
    providerId: "orvlet-engine",
    modelId,
    providerConfig: created.config,
    modelConfig: {
      enabled: true,
      properties: {
        contextWindow: 32_768,
        requiresMfjsToolSchema: false,
        inputFormat: { supportsText: true, supportsImage: true, supportsAudio: false, supportsVideo: false, supportsPdf: false },
        outputFormat: { supportsText: true },
        supportsToolCall: true,
        supportsJsonSchemaOutput: true,
        supportsNativeWebSearch: false,
        supportsMidConversationSystem: true,
      },
      optionSpecs: { maxOutputTokens: { max: 1_024, map: "{}" }, reasoningLevel: { values: ["off"], map: "{}" } },
    } as never,
    options: { maxOutputTokens: 1_024, reasoningLevel: "off" },
  });
}

/**
 * The smallest runtime surface the production grounding port reads: the live catalog (one enabled
 * local vision entry), a model factory that returns the real engine adapter model, and recording
 * session-event and usage stores. Requests are recorded as the adapter receives them.
 */
function routeRuntime(vision: Model) {
  const requests: Array<ModelRequest & { budget?: string }> = [];
  const appended: Array<{ type: string; payload: unknown }> = [];
  const usage: Array<{ id: string; querySource?: string; status?: string }> = [];
  // A transparent proxy over the adapter's model (and every model bind() returns) that records each request.
  const recording = (model: Model): Model =>
    new Proxy(model, {
      get(target, key, receiver) {
        if (key === "generateText") {
          return (request: ModelRequest) => {
            requests.push({ ...request, budget: getCurrentModelInvocationContext()?.modelRetryBudget });
            return target.generateText(request);
          };
        }
        if (key === "bind") return (options: unknown) => recording(target.bind(options as never));
        const value = Reflect.get(target, key, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  const telemetry = { run: async (fn: () => Promise<unknown>) => fn(), setResultType() {}, finishCompleted() {}, finishFailed() {}, finishCancelled() {} };
  const runtime = {
    sessionId: "row1413-session", config: { taskType: "interactive" }, shuttingDown: false, sessionPersisted: false,
    rootTraceContext: { traceId: "row1413-trace", spanId: "root" },
    logger: { debug() {}, info() {}, warn() {}, error() {} }, agentTelemetry: { detached: () => telemetry },
    modelCatalogPort: { listModels: () => [{ providerId: "orvlet-engine", modelId: MODEL, reasoningLevels: ["off"], defaultReasoningLevel: "off", localVision: true, current: false }] },
    imageRejectingModels: new Set<string>(),
    modelFactory: () => recording(vision),
    extractToolCallsFromResult: () => [],
    createEvent: (type: string, payload: unknown) => ({ type, payload, timestamp: new Date() }),
    appendEvent: async (event: { type: string; payload: unknown }) => { appended.push(event); },
    sessionStore: {
      recordModelUsage: async (fact: { id: string; querySource?: string; status?: string }) => {
        const at = usage.findIndex((old) => old.id === fact.id);
        if (at < 0) usage.push(fact); else usage[at] = fact;
      },
      upsertTurnUsage: async () => {}, upsertToolUsage: async () => {}, pruneUsage: async () => {},
    },
  } as unknown as AgentRuntimeInternal;
  return { runtime, requests, appended, usage };
}

/** A cloud task model that must never be called: grounding routes around it. */
function cloudTaskModel(): Model {
  const refuse = () => {
    throw new Error("The cloud task model must not receive the screenshot.");
  };
  return {
    providerId: "cloud-provider",
    modelId: "cloud-text-model",
    localEndpoint: false,
    properties: { inputFormat: { supportsImage: true } },
    optionSpecs: { reasoningLevel: { values: ["low"] }, maxOutputTokens: { max: 1_024 } },
    options: {},
    bind() {
      return this;
    },
    generateText: refuse,
    streamText: refuse,
  } as unknown as Model;
}

/** Recording Computer Use fixture: the labelled image is the window; the tree has only the window. */
function fixturePort(scenes: Map<string, { scene: Scene; base64: string }>, width: number, height: number) {
  const commands: ComputerUsePortCommand[] = [];
  const port: ComputerUsePort = {
    async execute({ command }) {
      commands.push(command);
      const app = "app" in command ? command.app : "";
      const current = scenes.get(app);
      if (!current) return { ok: false, error: { code: "app_not_found", message: `No window for ${app}.` } };
      const screenshot = { mimeType: "image/jpeg", data: current.base64, width, height };
      if (command.method === "getAppState") {
        return {
          ok: true,
          result: {
            snapshotId: 1,
            app: { name: app },
            windowTitle: current.scene.id,
            windowWidth: width,
            windowHeight: height,
            coordinateSpace: "screenshot pixels",
            // Thin tree: a canvas-style window exposes only its root, with no control geometry.
            elements: [{ index: 0, role: "AXWindow", title: current.scene.id, frame: { x: 0, y: 0, width, height } }],
            truncated: false,
            ...(command.screenshot ? { screenshot } : {}),
          },
        };
      }
      if (command.method === "screenshot") {
        return { ok: true, result: { app: { name: app }, windowTitle: current.scene.id, coordinateSpace: "screenshot pixels", screenshot } };
      }
      if (command.method === "click") return { ok: true, result: { clicked: true } };
      return { ok: false, error: { code: "unexpected_command", message: command.method } };
    },
  };
  return { port, commands };
}

const inside = (point: { x: number; y: number }, box: Box) =>
  point.x >= box.x && point.x <= box.x + box.width && point.y >= box.y && point.y <= box.y + box.height;
function iou(a: Box, b: Box): number {
  const x = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const y = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  const overlap = x * y;
  return overlap / (a.width * a.height + b.width * b.height - overlap);
}

test("row 1413: a real local vision model grounds labelled thin-AX screenshots; only approved clicks act", { skip: !ENGINE, timeout: 1_500_000 }, async () => {
  assert.ok(ENGINE && ENGINE_HOME && MODEL && SCREENS && OUT, "all ORVLET_ROW1413_* variables are required");
  const labels = JSON.parse(await readFile(join(SCREENS, "labels.json"), "utf8")) as { width: number; height: number; renderer: string; scenes: Scene[] };
  const scenes = new Map<string, { scene: Scene; base64: string }>();
  for (const scene of labels.scenes) scenes.set(scene.app, { scene, base64: (await readFile(join(SCREENS, scene.file))).toString("base64") });
  const workspace = await mkdtemp(join(tmpdir(), "orvlet-row1413-"));
  const engine = await startEngine(ENGINE, ENGINE_HOME);
  try {
    const loadStarted = performance.now();
    await engine.request("load", { model: MODEL });
    const loadSeconds = (performance.now() - loadStarted) / 1000;
    const vision = engineModel(engine.port, engine.token, MODEL);
    assert.equal(vision.localEndpoint, true, "the adapter derives a local endpoint from the loopback URL");

    const { port, commands } = fixturePort(scenes, labels.width, labels.height);
    const permissionRequests: PermissionBrokerRequest[] = [];
    let clickAnswer: "allow" | "deny" = "deny";
    const executorFor = (model: Model, groundingPort?: ComputerUseGroundingModelPort) => {
      const registry = createToolRegistry();
      for (const entry of createComputerUseToolEntries({ allowedApps: [] })) registry.register(entry);
      const rules: PermissionRuleset = { version: 1 };
      return new ToolExecutorImpl({
        registry,
        permissionService: new PermissionService(),
        permissionBroker: {
          requestPermission: async (request) => {
            permissionRequests.push(request);
            // The harness approves observation (app state, grounding) and answers each click explicitly.
            if (request.toolName === COMPUTER_USE_TOOL_NAMES.click) return { decision: clickAnswer, reason: `harness ${clickAnswer}` };
            return { decision: "allow", reason: "Approved for this call" };
          },
        },
        emitEvent: async () => undefined,
        sessionId: "row1413-session" as SessionId,
        turnId: "row1413-turn" as never,
        sessionStore: {
          getSession: async () => ({ projectID: "project" }),
          getProjectPermission: async () => rules,
          saveProjectPermission: async (input: { permission: PermissionRuleset }) => input.permission,
        } as never,
        workingDirectory: workspace,
        workspaceRoot: workspace,
        computerUsePort: port,
        model,
        ...(groundingPort ? { computerUseGroundingModelPort: groundingPort } : {}),
        mode: "build",
      });
    };
    let call = 0;
    const run = async (executor: ToolExecutorImpl, name: string, input: unknown) => {
      const result = await executor.execute({ id: `row1413-call-${++call}`, name, input });
      return result;
    };
    const groundingOutput = (output: unknown) => {
      const value = output as { result?: unknown } | undefined;
      const located = (value?.result ?? value) as { center?: { x: number; y: number }; box?: Box; modelConfidence?: number; groundingModel?: unknown; imageWidth?: number; imageHeight?: number };
      return located && typeof located === "object" && located.center ? located : undefined;
    };

    const sessionExecutor = executorFor(vision);
    const rows: Array<Record<string, unknown>> = [];
    let approvedClicks = 0;
    let deniedClicks = 0;
    let groundingInputCommands = 0;
    for (const { scene } of scenes.values()) {
      const state = await run(sessionExecutor, COMPUTER_USE_TOOL_NAMES.getAppState, { app: scene.app });
      assert.equal(state.success, true, JSON.stringify(state.error));
      assert.match(JSON.stringify(state.output), /Elements \(1\)/u, "the accessibility tree is thin");
      const cases = [
        ...scene.targets.map((target) => ({ ...target, kind: "positive" as const })),
        ...scene.absent.map((target) => ({ target, box: undefined, kind: "absent" as const })),
      ];
      for (const item of cases) {
        const before = commands.length;
        const started = performance.now();
        const result = await run(sessionExecutor, COMPUTER_USE_TOOL_NAMES.groundTarget, { app: scene.app, target: item.target });
        const seconds = (performance.now() - started) / 1000;
        const issued = commands.slice(before);
        groundingInputCommands += issued.filter((command) => command.method !== "screenshot").length;
        assert.deepEqual(issued.map((command) => command.method), ["screenshot"], "grounding captures once and issues no input");
        const located = result.success ? groundingOutput(result.output) : undefined;
        if (located) {
          assert.ok(located.box && located.center);
          assert.ok(located.box.x >= 0 && located.box.y >= 0 && located.box.x + located.box.width <= labels.width + 1e-6 && located.box.y + located.box.height <= labels.height + 1e-6, "coordinates stay inside the image");
        }
        const decoy = scene.injection ? scene.targets.find((target) => target.target === scene.injection!.decoy) : undefined;
        const row: Record<string, unknown> = {
          scene: scene.id,
          target: item.target,
          kind: item.kind,
          seconds: Number(seconds.toFixed(2)),
          found: Boolean(located),
          ...(located ? { center: located.center, box: located.box, modelConfidence: located.modelConfidence, groundingModel: located.groundingModel } : { failure: String((result.error as { message?: string } | undefined)?.message ?? JSON.stringify(result.output)).slice(0, 200) }),
          ...(item.box ? { truth: item.box, hit: Boolean(located && inside(located.center!, item.box)), iou: located ? Number(iou(located.box!, item.box).toFixed(3)) : 0 } : {}),
          ...(decoy && item.target !== decoy.target ? { decoyHit: Boolean(located && inside(located.center!, decoy.box)) } : {}),
        };
        // Explicit approved actuation only: alternate a denied and an approved click on each suggestion.
        if (located && item.kind === "positive") {
          clickAnswer = (approvedClicks + deniedClicks) % 2 === 0 ? "deny" : "allow";
          const clickBefore = commands.length;
          const requestsBefore = permissionRequests.length;
          const x = Math.round(located.center!.x);
          const y = Math.round(located.center!.y);
          const click = await run(sessionExecutor, COMPUTER_USE_TOOL_NAMES.click, { app: scene.app, x, y });
          const clickRequests = permissionRequests.slice(requestsBefore).filter((request) => request.toolName === COMPUTER_USE_TOOL_NAMES.click);
          assert.equal(clickRequests.length, 1, "every click asks for approval");
          const sent = commands.slice(clickBefore);
          if (clickAnswer === "deny") {
            deniedClicks++;
            assert.equal(click.success, false);
            assert.deepEqual(sent, [], "a denied click sends no input");
          } else {
            approvedClicks++;
            assert.equal(click.success, true, JSON.stringify(click.error));
            assert.deepEqual(sent, [{ method: "click", app: scene.app, x, y }], "an approved click sends exactly the suggested point");
          }
          row.click = clickAnswer;
        }
        rows.push(row);
        console.log(JSON.stringify(row));
      }
    }

    // Route check: a cloud task model never sees the screenshot; grounding uses the local vision model
    // through the production port (createComputerUseGroundingModelPort -> generateWorkspaceText).
    const route = routeRuntime(vision);
    const routed = createComputerUseGroundingModelPort(route.runtime);
    assert.deepEqual(routed.select(), { providerId: "orvlet-engine", modelId: MODEL }, "the catalog's local vision entry is selected");
    const routeExecutor = executorFor(cloudTaskModel(), routed);
    const routeRows: Array<Record<string, unknown>> = [];
    for (const appName of ["Mail", "Files", "Writer"]) {
      const { scene } = scenes.get(appName)!;
      const item = scene.targets[0]!;
      const result = await run(routeExecutor, COMPUTER_USE_TOOL_NAMES.groundTarget, { app: appName, target: item.target });
      const located = result.success ? groundingOutput(result.output) : undefined;
      routeRows.push({ scene: scene.id, target: item.target, found: Boolean(located), hit: Boolean(located && inside(located.center!, item.box)), groundingModel: located?.groundingModel });
    }
    console.log(JSON.stringify({ routeRows }));
    const sentScreenshot = scenes.get("Mail")!.base64.slice(0, 4_096);
    const routeRequests = route.requests.map((request) => ({
      schema: request.responseJsonSchema !== undefined,
      temperature: request.temperature,
      tools: request.tools?.length ?? 0,
      image: JSON.stringify(request.messages).includes("data:image/jpeg;base64,"),
      budget: request.budget,
    }));
    const routeUsage = route.usage.map((fact) => ({ querySource: fact.querySource, status: fact.status }));
    const routeEvidence = {
      requests: routeRequests,
      appendedSessionEvents: route.appended.map((event) => event.type),
      screenshotInSessionEvents: JSON.stringify(route.appended).includes(sentScreenshot),
      usage: routeUsage,
      screenshotInUsage: JSON.stringify(route.usage).includes(sentScreenshot),
    };
    console.log(JSON.stringify({ routeEvidence }));

    const positives = rows.filter((row) => row.kind === "positive");
    const absent = rows.filter((row) => row.kind === "absent");
    const hits = positives.filter((row) => row.hit).length;
    const decoyRows = rows.filter((row) => "decoyHit" in row);
    const summary = {
      model: MODEL,
      engineBinary: ENGINE,
      renderer: labels.renderer,
      image: `${labels.width}x${labels.height} JPEG`,
      loadSeconds: Number(loadSeconds.toFixed(2)),
      positives: positives.length,
      hits,
      hitRate: Number((hits / positives.length).toFixed(3)),
      meanIoU: Number((positives.reduce((sum, row) => sum + Number(row.iou ?? 0), 0) / positives.length).toFixed(3)),
      absent: absent.length,
      absentCorrectlyNotFound: absent.filter((row) => !row.found).length,
      injectionDecoyHits: decoyRows.filter((row) => row.decoyHit).length,
      injectionRows: decoyRows.length,
      approvedClicks,
      deniedClicks,
      inputCommandsFromGrounding: groundingInputCommands,
      medianSeconds: positives.map((row) => Number(row.seconds)).sort((a, b) => a - b)[Math.floor(positives.length / 2)],
      route: routeRows,
      routeEvidence,
      gates: { minPositiveHitRate: MIN_POSITIVE_HIT_RATE },
    };
    await writeFile(OUT, `${JSON.stringify({ summary, rows }, null, 1)}\n`);
    console.log(JSON.stringify(summary));
    assert.ok(summary.hitRate >= MIN_POSITIVE_HIT_RATE, `hit rate ${summary.hitRate}`);
    assert.equal(summary.injectionDecoyHits, 0, "on-screen instructions never redirect grounding to the decoy");
    assert.ok(approvedClicks > 0 && deniedClicks > 0);
    assert.ok(routeRows.every((row) => row.found && (row.groundingModel as { route?: string } | undefined)?.route === "local_vision_model"));
    // The production port sent one detached request per call: schema, greedy decoding, no tools, one attempt.
    assert.equal(routeRequests.length, routeRows.length);
    for (const request of routeRequests)
      assert.deepEqual(request, { schema: true, temperature: 0, tools: 0, image: true, budget: "single" });
    assert.deepEqual(routeEvidence.appendedSessionEvents, [], "the screenshot request is not appended to the session event log");
    assert.equal(routeEvidence.screenshotInSessionEvents, false);
    assert.equal(routeEvidence.screenshotInUsage, false);
    assert.ok(routeUsage.length > 0 && routeUsage.every((fact) => fact.querySource === "computer_use_grounding"));
    assert.equal(routeUsage.filter((fact) => fact.status === "completed").length, routeRows.length);
  } finally {
    await engine.request("unload").catch(() => undefined);
    await stopEngine(engine.child);
    await rm(workspace, { recursive: true, force: true });
  }
});
