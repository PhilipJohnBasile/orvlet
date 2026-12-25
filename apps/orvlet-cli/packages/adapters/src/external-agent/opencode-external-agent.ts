// Existing-server provider: runtime owns turns; the Host owns authenticated HTTP, SSE and passwords.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ExternalAgentPort, ExternalAgentBindingData, ExternalAgentSessionOptions, ExternalAgentTurnHandlers, ExternalAgentPromptBlock, ExternalAgentTurnResult, ExternalAgentUsageLimitsSnapshot } from "@orvlet/contracts";
import { openCodeTaskResponseSchema, type OpenCodeTaskTransport, type OpenCodeTaskResponse } from "@orvlet/shared/opencode-server";
import { externalAgentCapabilities } from "@orvlet/shared/ai-participants";
import { OpenCodeTaskEvents } from "./opencode-task-events.js";
import { toExternalAgentUsageLimits } from "./opencode-telemetry.js";

export class OpenCodeExternalAgent implements ExternalAgentPort {
  private state: ExternalAgentBindingData;
  private active?: AbortController;
  private token?: string;
  private closed = false;
  private catalog?: OpenCodeTaskResponse["catalog"];
  private lastUsageLimits?: ExternalAgentUsageLimitsSnapshot;
  private listeners = new Set<(options: ExternalAgentSessionOptions) => void>();
  constructor(private readonly options: { binding: ExternalAgentBindingData; workspacePath: string; transport: OpenCodeTaskTransport }) {
    this.state = structuredClone(options.binding);
  }
  get agentId() { return this.state.agentId; }
  get title() { return this.state.title; }
  binding() { return structuredClone(this.state); }
  usageLimits(): ExternalAgentUsageLimitsSnapshot | undefined {
    return this.lastUsageLimits ? structuredClone(this.lastUsageLimits) : undefined;
  }
  capabilities() { return externalAgentCapabilities("reported", { approvals: "relayed", resume: true, modelSwitch: true, planMode: this.sessionOptions().execution?.planMode ?? false, advertisedOptions: true, interrupt: true, questions: true }); }
  async prepareWorkingDirectory(_signal: AbortSignal) {
    if (this.state.useWorktree || this.state.worktree) throw new Error("An existing OpenCode server cannot create an Orvlet worktree.");
    if (this.state.cwd && this.state.cwd !== this.options.workspacePath) throw new Error("The OpenCode task directory changed.");
    this.state.cwd = this.options.workspacePath;
    return { cwd: this.options.workspacePath, createdWorktree: false };
  }
  sessionOptions(): ExternalAgentSessionOptions {
    return { execution: { transport: "opencode-http", planMode: this.catalog?.agents.some(a => a.id === "plan" && (a.mode === "primary" || a.mode === "all")) ?? false }, options: [
      { id: "model", name: "Model", category: "model", currentValue: this.state.selectedOptions?.model ?? "", values: this.catalog?.models.map(m => ({ id: JSON.stringify([m.providerId, m.id]), name: m.name })) ?? [] },
      { id: "agent", name: "Agent", category: "other", currentValue: this.state.selectedOptions?.agent ?? "build", values: this.catalog?.agents.filter(a => a.mode === "primary" || a.mode === "all").map(a => ({ id: a.id, name: a.name })) ?? [] },
    ], commands: [] };
  }
  subscribeSessionOptions(listener: (options: ExternalAgentSessionOptions) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  async discoverSessionOptions() {
    if (this.closed || this.active) throw new Error("OpenCode task is closed or busy.");
    const controller = new AbortController(); this.active = controller;
    let token: string | undefined;
    try {
      const connected = openCodeTaskResponseSchema.parse(await this.options.transport.request({ op: "connect", ...(this.state.openCodeServerUrl ? { url: this.state.openCodeServerUrl } : {}), ...(this.state.openCodeTarget ? { target: this.state.openCodeTarget } : {}) }, controller.signal));
      token = connected.token;
      controller.signal.throwIfAborted();
      if (this.closed || this.active !== controller || !token || !connected.catalog) throw new Error("OpenCode discovery became stale or returned no catalog.");
      this.catalog = connected.catalog;
      if (connected.usageLimits) this.lastUsageLimits = toExternalAgentUsageLimits(connected.usageLimits);
      const view = this.sessionOptions(); for (const listener of this.listeners) listener(view); return view;
    } finally {
      if (token) await this.options.transport.request({ op: "close", token }).catch(() => undefined);
      if (this.active === controller) this.active = undefined;
    }
  }
  async setSessionOption(id: string, value: string, persist?: (binding: ExternalAgentBindingData) => Promise<void>) {
    if (this.closed || this.active) throw new Error("Wait for the OpenCode task operation to finish before changing its options.");
    const option = this.sessionOptions().options.find(o => o.id === id);
    if (!this.catalog || !option?.values.some(v => v.id === value)) throw new Error("Refresh task options and choose a reported OpenCode model or primary agent.");
    const previous = this.state;
    const next = { ...previous, selectedOptions: { ...previous.selectedOptions, [id]: value } };
    const controller = new AbortController(); this.active = controller;
    try {
      await persist?.(structuredClone(next));
      if (this.closed || controller.signal.aborted || this.state !== previous) throw new Error("OpenCode option ownership changed before selection committed.");
      this.state = next;
      const view = this.sessionOptions(); for (const listener of this.listeners) listener(view); return view;
    } finally { if (this.active === controller) this.active = undefined; }
  }
  async runTurn(input: { mode?: string; prompt: ExternalAgentPromptBlock[]; cwd: string; signal: AbortSignal; handlers: ExternalAgentTurnHandlers; onSessionReady?(binding: ExternalAgentBindingData): Promise<void> }): Promise<ExternalAgentTurnResult> {
    if (this.closed || this.active) throw new Error("OpenCode task is closed or already running.");
    if (input.prompt.some(p => p.type !== "text")) throw new Error("This OpenCode server transport currently supports text prompts only.");
    if (input.signal.aborted) return { stopReason: "cancelled" };
    const controller = new AbortController(); this.active = controller;
    const signal = AbortSignal.any([input.signal, controller.signal]);
    let token: string | undefined;
    let completed = false;
    const request = async (command: Parameters<OpenCodeTaskTransport["request"]>[0]) => {
      signal.throwIfAborted();
      const value = openCodeTaskResponseSchema.parse(await this.options.transport.request(command, signal));
      signal.throwIfAborted();
      if (this.active !== controller || this.closed) throw new Error("OpenCode task connection became stale.");
      return value;
    };
    try {
      const connected = await request({ op: "connect", ...(this.state.openCodeServerUrl ? { url: this.state.openCodeServerUrl } : {}), ...(this.state.openCodeTarget ? { target: this.state.openCodeTarget } : {}) });
      token = connected.token; this.token = token;
      if (!token || !connected.catalog) throw new Error("The Host did not open an OpenCode transport.");
      this.catalog = connected.catalog; for (const listener of this.listeners) listener(this.sessionOptions());
      if (connected.usageLimits) {
        this.lastUsageLimits = toExternalAgentUsageLimits(connected.usageLimits);
        input.handlers.onUpdate({ type: "usage_limits", limits: this.lastUsageLimits });
      }
      if (!this.state.selectedOptions?.model) throw new Error("Choose an OpenCode model from this task's options before sending a prompt.");
      const [providerID, modelID] = z.tuple([z.string(), z.string()]).parse(JSON.parse(this.state.selectedOptions.model));
      const agent = input.mode === "plan" ? "plan" : (this.state.selectedOptions.agent ?? "build");
      const ready = await request({ op: "prepare", token, agent, model: { providerID, modelID } });
      if (!ready.target || ready.target.directory !== input.cwd || (this.state.openCodeServerUrl && ready.target.url !== this.state.openCodeServerUrl)) throw new Error("OpenCode returned a different task directory.");
      this.state.openCodeTarget = ready.target;
      await input.onSessionReady?.(this.binding());
      signal.throwIfAborted();
      if (this.active !== controller || this.closed) throw new Error("OpenCode admission became stale before the prompt.");
      const messageID = `msg_${randomUUID().replaceAll("-", "")}`;
      const events = new OpenCodeTaskEvents(ready.target, messageID, input.handlers, async (requestID, answer) => { await request({ op: "permission", token: token!, requestID, answer }); }, async requestID => { await request({ op: "rejectQuestion", token: token!, requestID }); }, async (requestID, content) => { await request({ op: "answerQuestion", token: token!, requestID, content }); });
      await request({ op: "prompt", token, messageID, text: input.prompt.map(p => p.type === "text" ? p.text : "").join("\n") });
      for (;;) {
        const response = await request({ op: "next", token });
        const result = await events.accept(response.event, signal);
        if (result) { completed = true; return result; }
      }
    } catch (error) {
      if (signal.aborted || this.closed) return { stopReason: "cancelled" };
      throw error;
    } finally {
      // A cancellation uses a separate bounded stdio request, since the turn signal is already aborted.
      if (token) await this.options.transport.request({ op: !completed ? "cancel" : "close", token }).catch(() => undefined);
      if (this.active === controller) { this.active = undefined; this.token = undefined; }
    }
  }
  async close() { this.closed = true; this.active?.abort(); if (this.token) await this.options.transport.request({ op: "cancel", token: this.token }).catch(() => undefined); }
}
