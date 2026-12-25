// One ACP session: an Orvlet app, its update stream and the running prompt (specs/acp.md).
// The app (and its runtime) owns turns, tools, admission and persistence; this class only starts
// turns, forwards cancellation and mode changes, and maps events.
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import type { TerminalReason } from "@orvlet/core";
import type { OrvletApp, UserPromptInput } from "../app/types.js";
import { acpModeState, currentAcpModeId, executionStateForAcpMode, needsStartModeReset } from "./modes.js";
import {
  AcpError,
  AcpErrorCode,
  type AcpSessionModeState,
  type AcpSessionUpdate,
  type AcpStopReason,
  type PromptOrvletMeta,
} from "./protocol.js";
import { TurnMeter, tokenBudgetReminder, type CapReason, type TurnUsage } from "./turn-meter.js";
import { transcriptReplayUpdates } from "./replay.js";
import type { AcpApp } from "./session-app.js";
import { internalSessionError, turnFailure } from "./session-errors.js";
import { SessionSdkControls, type SessionReader } from "./session-sdk.js";
import {
  checkStructuredOutput,
  externalContentPrompt,
  settleEventDelivery,
  stopReasonOf,
  structuredOutputRepairPrompt,
} from "./session-turn-support.js";
import type { AcpSessionUpdates } from "./session-updates.js";

export type { AcpApp } from "./session-app.js";

/** How long closing a session waits for its cancelled turn to end (and record its usage). */
export const ACP_CLOSE_TURN_WAIT_MS = 10_000;

/** `_meta.orvlet` of a finished prompt (specs/sdk-host-control.md, rows 1785, 1894, 1763). */
export interface PromptResultMeta {
  terminalReason: TerminalReason;
  turnId?: string;
  usage: TurnUsage;
  timings: { startedAt: string; endedAt: string; durationMs: number };
  /** The run was stopped by a cap or an interrupt; everything it did is kept. */
  partial?: boolean;
  costCap?: "unpriced";
  /** Tool calls a hook deferred in this run; the run waits for a person to decide (row 1828). */
  deferredToolCalls?: unknown[];
  structuredOutput?: unknown;
  /** The final assistant text of the run. */
  text: string;
  messageId?: string;
}

export interface AcpPromptResult {
  stopReason: AcpStopReason;
  _meta: { orvlet: PromptResultMeta };
}

const STOP_REASON_OF_CAP: Record<CapReason, AcpStopReason> = {
  max_turns: "max_turn_requests",
  budget_exhausted: "max_tokens",
};

export class AcpSession {
  /** What the running prompt has used; fed by the runtime events of this session. */
  private meter: TurnMeter | undefined;
  /** Set when the host asked for the stop (`session/cancel`), as opposed to a cap. */
  private hostCancelled = false;
  private capAbort: CapReason | undefined;
  /** The SDK host-control side: hook events, the task tree, MCP control, introspection, forks. */
  readonly sdk: SessionSdkControls;
  private running: AbortController | undefined;
  /** The running turn; closing waits for it so its usage and transcript are recorded. */
  private runningTurn: Promise<unknown> | undefined;
  private activeTurnId: SessionEvent["turnId"];
  private readonly externalSourceLeases = new Map<symbol, string>();
  private readonly unsubscribe: () => void;
  private closed = false;

  constructor(
    readonly id: string,
    readonly cwd: string,
    private readonly app: AcpApp,
    readonly updates: AcpSessionUpdates,
    /** Extension notifications to the client (`_orvlet/turn/started`). */
    private readonly notify: (method: string, params: unknown) => void = () => undefined,
    /** Stored sessions and their messages, for the background-task tree (row 1778). */
    reader?: SessionReader,
    /** Workspace identity of this session when distinct from `cwd` (specs/acp.md). */
    readonly workspaceIdentity?: string,
  ) {
    this.sdk = new SessionSdkControls(
      {
        id,
        app,
        isClosed: () => this.closed,
        isRunning: () => this.running !== undefined,
        notify: (method, params) => this.notify(method, params),
      },
      reader,
    );
    this.unsubscribe = app.runtime.subscribeEvents({
      onSessionEvent: (event: SessionEvent) => {
        if (event.type === SessionEventType.TurnStarted) {
          this.activeTurnId = event.turnId;
          updates.setTurnId(event.turnId === undefined ? undefined : String(event.turnId));
          if (event.turnId !== undefined) this.notify("_orvlet/turn/started", { sessionId: id, turnId: String(event.turnId) });
        }
        this.meter?.observe(event);
        this.sdk.observe(event);
        if (
          (event.type === SessionEventType.TurnComplete ||
            event.type === SessionEventType.TurnError) &&
          event.turnId === this.activeTurnId
        ) {
          this.activeTurnId = undefined;
          this.externalSourceLeases.clear();
        }
        updates.onEvent(event);
      },
    });
  }

  get isPrompting(): boolean {
    return this.running !== undefined;
  }

  modeState(allowClientFullAccess: boolean): AcpSessionModeState {
    return acpModeState(this.executionState(), allowClientFullAccess);
  }

  private executionState() {
    return { mode: this.app.runtime.getMode(), planEnabled: this.app.runtime.getPlanEnabled() };
  }

  /** Every ACP session starts in Ask before changes, whatever mode it was stored with. */
  async resetStartMode(options: { keepPlan?: boolean } = {}): Promise<void> {
    const state = this.executionState();
    const keepPlan = options.keepPlan === true && state.planEnabled;
    if (keepPlan ? state.mode !== "build" : needsStartModeReset(state))
      await this.app.runtime.setExecutionState({ mode: "build", planEnabled: keepPlan });
  }

  async setMode(modeId: string, allowClientFullAccess: boolean): Promise<void> {
    const patch = executionStateForAcpMode(modeId, allowClientFullAccess);
    // Outside content in the running turn must not gain approval-free writes by a mode change in
    // the middle of its own turn (specs/acp.md, "External content").
    if (patch.mode !== undefined && patch.mode !== "build" && this.externalSourceLeases.size > 0)
      throw new AcpError(
        AcpErrorCode.InvalidParams,
        "The mode cannot leave Ask before changes or Plan while external content is part of the running turn.",
      );
    try {
      await this.app.runtime.setExecutionState(patch);
    } catch (error) {
      throw new AcpError(
        AcpErrorCode.InternalError,
        error instanceof Error ? error.message : "The mode could not be changed.",
      );
    }
    this.updates.push({
      sessionUpdate: "current_mode_update",
      currentModeId: currentAcpModeId(this.executionState()),
    });
    await this.updates.drain();
  }

  async replayTranscript(): Promise<void> {
    const transcript = await this.app.loadSessionTranscript();
    for (const update of transcriptReplayUpdates(transcript, this.cwd)) this.updates.push(update);
    await this.updates.drain();
  }

  async prompt(input: UserPromptInput, meta: PromptOrvletMeta = {}): Promise<AcpPromptResult> {
    if (this.closed) throw new AcpError(AcpErrorCode.ResourceNotFound, "The session is closed.");
    if (this.running)
      throw new AcpError(
        AcpErrorCode.InvalidRequest,
        "A prompt is already running in this session.",
      );
    // The decisions a person made for deferred tool calls since the run stopped (row 1828); a resumed
    // session reads its stored calls before the turn so a decision applies to the repeated call.
    await this.app.runtime.loadDeferredToolCalls?.();
    const decisions = meta.resumeDeferred === true ? this.app.runtime.deferredDecisionsNote?.() : undefined;
    const decisionNote = decisions ? `<system-reminder>${decisions}</system-reminder>\n\n` : "";
    const text =
      meta.tokenBudget === undefined
        ? `${decisionNote}${input.text}`
        : `${tokenBudgetReminder(meta.tokenBudget)}\n\n${decisionNote}${input.text}`;
    const first = { ...input, text };
    const turn = (prompt: UserPromptInput) => (signal: AbortSignal) =>
      this.app.submitPrompt(prompt, {
        abortSignal: signal,
        ...(meta.verbatim ? { verbatim: true } : {}),
        ...(meta.traceContext ? { traceContext: meta.traceContext } : {}),
      });
    const run = await this.runTurn(turn(first), meta);
    if (!meta.outputSchema || run.meta.terminalReason !== "completed") return this.result(run, meta);
    // Structured output: the final text must be JSON that matches the schema; the model gets the
    // validation errors and repairs it up to `outputRetries` times (the same conversation).
    const retries = meta.outputRetries ?? 2;
    let last = run;
    for (let attempt = 0; ; attempt += 1) {
      const check = checkStructuredOutput(last.meta.text, meta.outputSchema);
      if (check.ok) return this.result({ ...last, meta: { ...last.meta, structuredOutput: check.value } }, meta);
      if (attempt >= retries) {
        return this.result(
          { ...last, meta: { ...last.meta, terminalReason: "structured_output_retries_exhausted" as const } },
          meta,
        );
      }
      const repair = { text: structuredOutputRepairPrompt(check.errors) };
      const next = await this.runTurn(turn(repair), meta, last.meta);
      last = next;
      if (next.meta.terminalReason !== "completed") return this.result(next, meta);
    }
  }

  private result(run: TurnRun, meta: PromptOrvletMeta): AcpPromptResult {
    return {
      stopReason: run.stopReason,
      _meta: { orvlet: { ...run.meta, ...(meta.messageId ? { messageId: meta.messageId } : {}) } },
    };
  }

  /** Joins more user input to the running turn (row 1763); the turn answers it with its own reply. */
  async steer(text: string, expectedTurnId?: string): Promise<{ delivery: "joined"; turnId: string }> {
    if (this.closed) throw new AcpError(AcpErrorCode.ResourceNotFound, "The session is closed.");
    const turnId = this.activeTurnId;
    if (!this.running || !turnId)
      throw new AcpError(AcpErrorCode.InvalidRequest, "No turn is running in this session to steer.");
    if (expectedTurnId !== undefined && expectedTurnId !== String(turnId))
      throw new AcpError(AcpErrorCode.InvalidRequest, "The turn the steer was meant for has already ended.", {
        reason: "stale_turn",
        activeTurnId: String(turnId),
      });
    let result: Awaited<ReturnType<OrvletApp["steerTurn"]>>;
    try {
      result = await this.app.steerTurn(text, { delivery: "guide", expectedTurnId: turnId });
    } catch (error) {
      throw internalSessionError(error);
    }
    if (result.kind === "rejected")
      throw new AcpError(AcpErrorCode.InvalidRequest, `The input could not join the running turn (${result.reason}).`, {
        reason: result.reason,
      });
    return { delivery: "joined", turnId: String(turnId) };
  }

  /** The id of the running turn, when one runs. */
  get runningTurnId(): string | undefined {
    return this.running && this.activeTurnId ? String(this.activeTurnId) : undefined;
  }

  /** The ACP mode id (`build`, `edit`, `plan`, `yolo`) the session is in now. */
  currentModeId(): string {
    return currentAcpModeId(this.executionState());
  }

  /** Applies the configuration keys the runtime reads live (specs/client-protocol-extensions.md, row 1925). */
  applyConfig(patch: { compactEnabled?: boolean; rewindEnabled?: boolean; modelAnomalyGuard?: Record<string, number> }): void {
    this.app.runtime.updateConfig?.(patch);
  }

  /** True when the session already ran a turn, so the provider's prompt cache for it may be warm. */
  async cacheWarm(): Promise<boolean> {
    return (await this.sdk.listTurns()).length > 0;
  }

  /** The app's plugin and MCP views, for `_orvlet/plugins/reload`. */
  get pluginView(): Pick<AcpApp, "listPlugins" | "listMcpServers"> {
    return { listPlugins: this.app.listPlugins?.bind(this.app), listMcpServers: this.app.listMcpServers?.bind(this.app) };
  }

  /** Adds separately sourced text as untrusted context, starting a turn or joining its guide inbox. */
  async addExternalContent(
    source: string,
    content: string,
  ): Promise<{ delivery: "started"; stopReason: AcpStopReason } | { delivery: "joined" }> {
    if (this.closed) throw new AcpError(AcpErrorCode.ResourceNotFound, "The session is closed.");
    if (this.app.runtime.getMode() !== "build")
      throw new AcpError(
        AcpErrorCode.InvalidParams,
        "External content can only be added in Ask before changes or Plan mode.",
      );

    const wrapped = externalContentPrompt(source, content);
    const releaseSource = this.trackExternalSource(source);
    if (this.running) {
      const expectedTurnId = this.activeTurnId;
      if (!expectedTurnId) {
        releaseSource();
        throw new AcpError(
          AcpErrorCode.InvalidRequest,
          "No active turn is available to receive external content.",
        );
      }
      let result: Awaited<ReturnType<OrvletApp["steerTurn"]>>;
      try {
        result = await this.app.steerTurn(wrapped, {
          delivery: "guide",
          expectedTurnId,
          inputPresentation: "external_content_steer",
        });
      } catch (error) {
        // The app facade can fail after CommandInbox accepted the input (for example while
        // recording input history). Keep the source lease until turn end on an ambiguous outcome.
        if (error instanceof AcpError) throw error;
        throw internalSessionError(error);
      }
      if (result.kind === "rejected") {
        releaseSource();
        throw new AcpError(
          AcpErrorCode.InvalidRequest,
          `External content could not join the active turn (${result.reason}).`,
        );
      }
      return { delivery: "joined" };
    }

    try {
      const result = await this.runTurn((signal) =>
        this.app.submitPrompt(
          { text: wrapped },
          { abortSignal: signal, inputPresentation: "external_content" },
        ),
      );
      return { delivery: "started", stopReason: result.stopReason };
    } catch (error) {
      releaseSource();
      throw error;
    }
  }

  getExternalContentSources(): string[] {
    return [...new Set(this.externalSourceLeases.values())];
  }

  private trackExternalSource(source: string): () => void {
    const lease = Symbol("acp-external-content");
    this.externalSourceLeases.set(lease, source);
    return () => this.externalSourceLeases.delete(lease);
  }

  private async runTurn(
    submit: (signal: AbortSignal) => Promise<import("@orvlet/core").TurnResult>,
    meta: PromptOrvletMeta = {},
    previous?: PromptResultMeta,
  ): Promise<TurnRun> {
    const controller = new AbortController();
    this.running = controller;
    this.hostCancelled = false;
    this.capAbort = undefined;
    this.updates.setInterrupted(false);
    // A repair turn of a structured-output prompt keeps counting against the same caps.
    const meter =
      previous && this.meter
        ? this.meter
        : new TurnMeter(
            {
              ...(meta.maxTurns !== undefined ? { maxTurns: meta.maxTurns } : {}),
              ...(meta.maxCostUsd !== undefined ? { maxCostUsd: meta.maxCostUsd } : {}),
              ...(meta.tokenBudget !== undefined ? { tokenBudget: meta.tokenBudget } : {}),
            },
            (reason) => {
              this.capAbort = reason;
              controller.abort(new Error(`Stopped by the run's ${reason === "max_turns" ? "turn" : "budget"} cap`));
            },
          );
    this.meter = meter;
    const startedAt = new Date(meter.startedAt);
    let turn: Promise<import("@orvlet/core").TurnResult>;
    try {
      turn = submit(controller.signal);
    } catch (error) {
      if (this.running === controller) this.running = undefined;
      this.externalSourceLeases.clear();
      throw turnFailure(error);
    }
    this.runningTurn = turn;
    const finish = (stopReason: AcpStopReason, reasonIn: TerminalReason, result?: import("@orvlet/core").TurnResult): TurnRun => {
      const endedAt = new Date();
      const cap = this.capAbort;
      // A run a hook stopped with `defer` waits for a person: it is reported as an interruption that
      // names the pending calls (specs/sdk-host-control.md, row 1828).
      const deferred = (this.app.runtime.listDeferredToolCalls?.() ?? []).filter(
        (call) => call.status === "pending" && call.deferredAt >= meter.startedAt,
      );
      const reason: TerminalReason = reasonIn === "completed" && deferred.length > 0 ? "interrupted" : reasonIn;
      const partial = cap !== undefined || reason === "interrupted";
      return {
        stopReason,
        meta: {
          terminalReason: reason,
          ...(result?.turnId ? { turnId: String(result.turnId) } : {}),
          usage: meter.usage(),
          timings: {
            startedAt: startedAt.toISOString(),
            endedAt: endedAt.toISOString(),
            durationMs: endedAt.getTime() - startedAt.getTime(),
          },
          ...(partial ? { partial: true as const } : {}),
          ...(deferred.length > 0 ? { deferredToolCalls: deferred } : {}),
          ...(meter.costCap ? { costCap: meter.costCap } : {}),
          text: result?.response ?? "",
        },
      };
    };
    try {
      const result = await turn;
      await settleEventDelivery(this.updates);
      if (this.capAbort) return finish(STOP_REASON_OF_CAP[this.capAbort], this.capAbort, result);
      if (controller.signal.aborted) return finish("cancelled", "interrupted", result);
      return finish(stopReasonOf(result.events), "completed", result);
    } catch (error) {
      await settleEventDelivery(this.updates);
      if (this.capAbort) return finish(STOP_REASON_OF_CAP[this.capAbort], this.capAbort);
      if (controller.signal.aborted) return finish("cancelled", "interrupted");
      if (error instanceof AcpError) throw error;
      throw turnFailure(error);
    } finally {
      if (this.running === controller) this.running = undefined;
      if (this.runningTurn === turn) this.runningTurn = undefined;
      this.externalSourceLeases.clear();
    }
  }

  cancel(): void {
    this.hostCancelled = true;
    this.updates.setInterrupted(true);
    this.running?.abort(new Error("Cancelled by the ACP client"));
  }

  /**
   * Cancels the running turn and waits for it to end (bounded) before the app closes, so the turn
   * records its cancellation and usage instead of being cut off by the closing store.
   */
  async close(waitMs = ACP_CLOSE_TURN_WAIT_MS): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.sdk.close();
    this.cancel();
    const turn = this.runningTurn;
    if (turn) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        turn.catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, waitMs);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
    await this.updates.drain();
    this.unsubscribe();
    await this.app.close?.();
  }

  send(update: AcpSessionUpdate): void {
    this.updates.push(update);
  }
}

interface TurnRun {
  stopReason: AcpStopReason;
  meta: PromptResultMeta;
}
