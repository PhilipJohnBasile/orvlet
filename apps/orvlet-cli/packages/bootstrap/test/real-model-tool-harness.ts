// Shared harness for opt-in real-model tool runs (rows 1539 and 1574,
// docs/parity-workstreams/receipts/ledger-close-20261017/): the real protocol agent on the desktop
// presentation surface, over in-memory stdio, in a disposable home; a real local model served by
// the Orvlet Engine from the model files already on this Mac (nothing is downloaded); a recording
// relay on 127.0.0.1. The test Host answers like the Local Host only for the requests a test
// registers. Approvals are allowed once only for the listed tools; every other approval is denied.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startOrvletEngineProcess } from "../../../../../packages/desktop/src/main/orvletEngineProcess.ts";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";
import { runTurn, startRecordingRelay, useModelId, type RecordingRelay, type TurnRecord } from "./memory-rag-acceptance-runner.ts";
import { FakeHost } from "./v4-host-harness.ts";

export const REPO_ROOT = resolve(import.meta.dirname, "../../../../..");
export const DEFAULT_ENGINE = join(REPO_ROOT, "packages/desktop/native/orvlet-engine/.build/release/orvlet-engine");

export interface RealModelRig {
  home: AcpHome;
  relay: RecordingRelay;
  host: FakeHost;
  model: string;
  approvals: Array<{ toolName: string; decision: "allowOnce" | "deny" | "stopped" }>;
  turn(label: string, prompt: string, timeoutMs: number): Promise<TurnRecord>;
  /** A further turn of an existing task (same session and conversation). */
  continueTurn(sessionId: string, label: string, prompt: string, timeoutMs: number): Promise<TurnRecord>;
  close(): Promise<void>;
}

type PendingInteraction = { interactionId: string; kind: string; payload: { toolName?: string; options?: Array<{ optionId: string; kind?: string }> } };

function pendingOf(payload: Record<string, unknown> | undefined): PendingInteraction[] {
  let value: unknown;
  const snapshot = payload?.snapshot as Record<string, unknown> | undefined;
  if (payload?.kind === "snapshot" && snapshot && "pendingInteractions" in snapshot) value = snapshot.pendingInteractions;
  for (const delta of (payload?.deltas ?? []) as Array<{ op?: string; patch?: Record<string, unknown> }>) {
    if (delta.op === "state.updated" && delta.patch && "pendingInteractions" in delta.patch) value = delta.patch.pendingInteractions;
  }
  return Array.isArray(value) ? (value as PendingInteraction[]) : [];
}

/** Starts the engine with the cached model whose id contains `modelMatch`, and the agent. */
export async function startRealModelRig(options: {
  modelMatch: string;
  engineHome?: string;
  /** Extra model library folders (for example ~/.orvlet/models), read only. */
  libraryFolders?: string[];
  engineExecutable?: string;
  contextTokens?: number;
  modelProperties: Record<string, unknown>;
  allowTools: ReadonlySet<string>;
  responders?: Record<string, (params: unknown) => unknown>;
}): Promise<RealModelRig> {
  const teardown: Array<() => Promise<unknown>> = [];
  const close = async () => {
    for (const step of teardown.reverse()) await step().catch(() => undefined);
  };
  try {
    const state = await mkdtemp(join(tmpdir(), "orvlet-real-tool-"));
    teardown.push(() => rm(state, { recursive: true, force: true }));
    const token = randomBytes(32).toString("hex");
    const engine = await startOrvletEngineProcess({
      executablePath: options.engineExecutable ?? DEFAULT_ENGINE,
      token,
      engineOptions: {
        home: options.engineHome ?? process.env.HOME!, stateDirectory: state, promptReuse: true, idleUnloadSeconds: 0,
        ...(options.libraryFolders ? { libraryFolders: options.libraryFolders.map((path, index) => ({ id: `library-${index}`, path })) } : {}),
      } as never,
      logger: { info() {}, warn() {} } as never,
      startTimeoutMs: 60_000,
    });
    teardown.push(() => engine.stop());
    const models = (await engine.request("listModels")) as Array<{ id: string; capabilities?: string[] }>;
    const found = models.find((candidate) => candidate.id.includes(options.modelMatch));
    assert.ok(found, `a cached model matching ${options.modelMatch} is required; nothing is downloaded. Found: ${models.map((m) => m.id).join(", ").slice(0, 600)}`);
    await engine.request("load", { model: found.id, ...(options.contextTokens ? { contextTokens: options.contextTokens } : {}) });
    const relay = await startRecordingRelay(new URL(`http://127.0.0.1:${engine.port}/v1`), token);
    teardown.push(() => relay.close());
    const home = await createAcpHome(relay.port, undefined, { modelProperties: options.modelProperties });
    teardown.push(() => home.cleanup());
    await useModelId(home, found.id);

    const host = new FakeHost();
    host.heldServerRequestMethods.add("interaction/requestPermission");
    host.heldServerRequestMethods.add("interaction/requestUserInput");
    for (const [method, responder] of Object.entries(options.responders ?? {})) host.serverResponders.set(method, responder);
    const approvals: RealModelRig["approvals"] = [];
    const handled = new Set<string>();
    host.frameListeners.add((wire) => {
      const topic = String(wire.topic ?? "");
      if (!topic.startsWith("conversation/")) return;
      const sessionId = topic.slice("conversation/".length);
      for (const interaction of pendingOf((wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload)) {
        if (handled.has(interaction.interactionId)) continue;
        handled.add(interaction.interactionId);
        const toolName = interaction.payload.toolName ?? interaction.kind;
        const allow = interaction.payload.options?.find((option) => option.kind === "allowOnce");
        const deny = interaction.payload.options?.find((option) => option.kind === "deny");
        if (interaction.kind === "permission" && allow && options.allowTools.has(toolName)) {
          approvals.push({ toolName, decision: "allowOnce" });
          void host.command("resolveInteraction", sessionId, { interactionId: interaction.interactionId, answer: { optionId: allow.optionId } }).catch(() => undefined);
        } else if (interaction.kind === "permission" && deny) {
          approvals.push({ toolName, decision: "deny" });
          void host.command("resolveInteraction", sessionId, { interactionId: interaction.interactionId, answer: { optionId: deny.optionId, freeText: "This run denies that tool." } }).catch(() => undefined);
        } else {
          approvals.push({ toolName, decision: "stopped" });
          void host.command("stop", sessionId, {}).catch(() => undefined);
        }
      }
    });
    const agent = runOrvletProtocolAgent({
      cwd: home.workspace,
      env: home.env,
      input: host.input,
      output: host.output,
      presentationSurface: "orvlet_desktop",
      version: "real-model-tool-run",
    });
    teardown.push(async () => {
      host.input.end();
      await agent.catch(() => undefined);
    });
    return {
      home,
      relay,
      host,
      model: found.id,
      approvals,
      turn: (label, prompt, timeoutMs) => runTurn({ host, close: async () => {} }, relay, { label, workspace: home.workspace, prompt, timeoutMs, agentInstance: 1 }),
      async continueTurn(sessionId, label, prompt, timeoutMs) {
        const started = Date.now();
        const first = relay.exchanges.length;
        const rowsBefore = host.rows(sessionId).length;
        const sent = await host.command("sendText", sessionId, { text: prompt });
        assert.equal(sent.status, "accepted", `sendText ${String(sent.status)}`);
        let timedOut = false;
        try {
          await host.waitFor(() => host.rows(sessionId).slice(rowsBefore).some((row) => row.kind === "assistantText" && row.state === "complete") && ["completedSuccess", "completedInterrupted", "error"].includes(String(host.control(sessionId)?.phase)), timeoutMs, `${label} to finish`);
        } catch {
          timedOut = true;
          await host.command("stop", sessionId, {}).catch(() => undefined);
        }
        const rows = host.rows(sessionId).slice(rowsBefore);
        const assistantTexts = rows.filter((row) => row.kind === "assistantText").map((row) => String(row.text ?? ""));
        return {
          label, agentInstance: 1, sessionId, workspace: home.workspace, prompt,
          phase: String(host.control(sessionId)?.phase ?? "unknown"), timedOut, assistantTexts,
          answer: assistantTexts.filter((text) => text.trim()).at(-1) ?? "",
          toolCalls: rows.filter((row) => row.kind === "toolCall").map((row) => ({ name: String(row.toolName ?? ""), status: String(row.status ?? "") })),
          exchangeRange: [first, relay.exchanges.length], seconds: Math.round((Date.now() - started) / 1000),
        };
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Tool calls the model made (from the relay), in order, with parsed arguments. */
export function modelToolCalls(relay: RecordingRelay): Array<{ name: string; arguments: Record<string, unknown> | null }> {
  return relay.exchanges.flatMap((exchange) =>
    exchange.responseToolCalls.map((call) => {
      try {
        return { name: call.name, arguments: JSON.parse(call.arguments) as Record<string, unknown> };
      } catch {
        return { name: call.name, arguments: null };
      }
    }),
  );
}
