// Shared driver for the rows 1517 and 1521 protocol-agent tests: runs a scripted tool-call sequence
// through the real stdio protocol agent (real tool executor and permission flow), answers each
// permission prompt as the step says, records every prompt and the tool results the model saw, and
// refuses (and records) every outgoing socket that is not loopback.
import assert from "node:assert/strict";
import net from "node:net";
import { startProtocolAgent, type ModelStep, type ProtocolAgentHarness } from "../../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";
import type { AcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

export interface ScriptedStep {
  label: string;
  call: { name: string; arguments: Record<string, unknown> };
  /** How the user answers if the call asks; undefined means it must not ask. */
  answer?: "allow" | "deny";
}

export interface ScriptedRun {
  prompts: Array<{ label: string; payload: string; options: string[] }>;
  toolResults: string[];
  externalAttempts: string[];
  offeredTools: string[];
}

const FINAL = "Scripted run finished.";

export async function runScriptedAgent(options: {
  steps: readonly ScriptedStep[];
  /** Answers every model turn instead of `steps` (a real model); any permission prompt is then denied and recorded. */
  respond?: (body: Record<string, unknown>, index: number) => Promise<ModelStep>;
  userText: string;
  mode: "yolo" | "default";
  prepareHome: (home: AcpHome) => Promise<void>;
  onHome?: (home: AcpHome) => void;
  /** Runs after the turn and before the harness (and its temporary home) is removed. */
  beforeClose?: (home: AcpHome) => Promise<void>;
}): Promise<ScriptedRun> {
  const externalAttempts: string[] = [];
  const originalConnect = net.Socket.prototype.connect;
  const loopback = new Set(["127.0.0.1", "::1", "localhost", "::ffff:127.0.0.1"]);
  net.Socket.prototype.connect = function patchedConnect(this: net.Socket, ...args: unknown[]) {
    const first = args[0] as { host?: string; port?: unknown; path?: string } | number | string;
    const target = typeof first === "object" && first !== null ? first : { port: first, host: typeof args[1] === "string" ? args[1] : undefined };
    if ("path" in target && target.path) return (originalConnect as (...a: unknown[]) => net.Socket).apply(this, args);
    const host = String(target.host ?? "localhost");
    if (!loopback.has(host)) {
      externalAttempts.push(host);
      process.nextTick(() => this.destroy(new Error(`fixture refused a connection to ${host}`)));
      return this;
    }
    return (originalConnect as (...a: unknown[]) => net.Socket).apply(this, args);
  } as typeof net.Socket.prototype.connect;

  let harness: ProtocolAgentHarness | undefined;
  const prompts: ScriptedRun["prompts"] = [];
  const toolResults: string[] = [];
  let offeredTools: string[] = [];
  let current = -1;
  try {
    harness = await startProtocolAgent(
      async (body, index): Promise<ModelStep> => {
        current = index;
        const request = body as { messages?: Array<{ role?: string; content?: unknown }>; tools?: Array<{ function?: { name?: string; description?: string } }> };
        if (index === 0) {
          // Sent tools plus the deferred tools ToolSearch's index lists (callable by exact name,
          // specs/provider-neutral-models.md "Tool search").
          const search = request.tools?.find((tool) => tool.function?.name === "ToolSearch")?.function?.description ?? "";
          const deferredIndex = search.split(/^Deferred tools \(\d+\), name: summary:$/mu)[1] ?? "";
          offeredTools = [
            ...(request.tools ?? []).map((tool) => tool.function?.name ?? ""),
            ...[...deferredIndex.matchAll(/^- ([^:\s]+)/gmu)].map((match) => match[1]!),
          ];
        }
        const lastTool = [...(request.messages ?? [])].reverse().find((message) => message.role === "tool");
        if (index > 0) toolResults[index - 1] = typeof lastTool?.content === "string" ? lastTool.content : JSON.stringify(lastTool?.content ?? null);
        if (options.respond) {
          const answer = await options.respond(body, index);
          return "text" in answer ? { text: `${answer.text}\n\n${FINAL}` } : answer;
        }
        const step = options.steps[index];
        return step ? { toolCall: step.call } : { text: FINAL };
      },
      {
        modelProperties: { contextWindow: 128_000, promptProfile: "full" },
        prepareHome: async (home) => {
          options.onHome?.(home);
          await options.prepareHome(home);
        },
      },
    );
    harness.host.heldServerRequestMethods.add("interaction/requestPermission");
    const created = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: options.mode } });
    assert.equal(created.status, "accepted", JSON.stringify(created));
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await harness.host.subscribe(sessionId);
    await harness.host.command("sendText", sessionId, { text: options.userText });
    const handled = new Set<string>();
    const start = Date.now();
    const done = () => harness!.host.rows(sessionId).some((row) => row.kind === "assistantText" && typeof row.text === "string" && row.text.endsWith(FINAL) && row.state === "complete");
    while (!done()) {
      assert.ok(Date.now() - start < (options.respond ? 1_000_000 : 120_000), `timed out at step ${current}`);
      let pending: Array<{ interactionId: string; payload: { kind: string; options: Array<{ optionId: string; kind?: string }> } }> = [];
      for (const wire of harness.host.frames) {
        if (wire.topic !== `conversation/${sessionId}`) continue;
        const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
        const snapshot = payload?.snapshot as { pendingInteractions?: typeof pending } | undefined;
        if (payload?.kind === "snapshot" && snapshot?.pendingInteractions) pending = snapshot.pendingInteractions;
        for (const delta of (payload?.deltas ?? []) as Array<{ op?: string; patch?: { pendingInteractions?: typeof pending } }>) {
          if (delta.op === "state.updated" && delta.patch?.pendingInteractions) pending = delta.patch.pendingInteractions;
        }
      }
      for (const interaction of pending) {
        if (handled.has(interaction.interactionId) || interaction.payload.kind !== "permission") continue;
        handled.add(interaction.interactionId);
        const step = options.steps[current];
        const answer = options.respond ? "deny" : step?.answer;
        prompts.push({ label: step?.label ?? `step ${current}`, payload: JSON.stringify(interaction.payload), options: interaction.payload.options.map((option) => option.optionId) });
        assert.ok(answer, `${step?.label ?? current} must not ask: ${JSON.stringify(interaction.payload)}`);
        const choice =
          answer === "allow"
            ? interaction.payload.options.find((candidate) => /allow/iu.test(`${candidate.kind ?? ""} ${candidate.optionId}`))
            : interaction.payload.options.find((candidate) => /deny|reject/iu.test(`${candidate.kind ?? ""} ${candidate.optionId}`));
        assert.ok(choice, JSON.stringify(interaction.payload.options));
        const resolved = await harness.host.command("resolveInteraction", sessionId, { interactionId: interaction.interactionId, answer: { optionId: choice.optionId } });
        assert.equal(resolved.status, "accepted", JSON.stringify(resolved));
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await options.beforeClose?.(harness.home);
    return { prompts, toolResults, externalAttempts, offeredTools };
  } finally {
    net.Socket.prototype.connect = originalConnect;
    await harness?.close();
  }
}
