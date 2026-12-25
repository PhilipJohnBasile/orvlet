/**
 * `ExternalAgentPort` over the AG-UI 1.0 HTTP + SSE binding (specs/ag-ui-agents.md): one POST per
 * turn, runtime validation of every event, translation onto the existing updates/notices chain.
 * The endpoint must be loopback (re-checked here before any request), redirects are refused, and
 * malformed input is reported through notices instead of being rendered.
 */
import { aguiAgentCapabilities, type AiCapabilities } from "@orvlet/shared/ai-participants";
import { randomUUID } from "node:crypto";
import type {
  ExternalAgentBindingData,
  ExternalAgentPort,
  ExternalAgentPromptBlock,
  ExternalAgentTurnHandlers,
  ExternalAgentTurnResult,
  ExternalAgentWorkingDirectory,
} from "@orvlet/contracts";
import {
  createAguiSseParser,
  describeAguiEndpoint,
  parseAguiEvent,
  validateAguiEndpoint,
  type AguiEvent,
  type AguiSseFrame,
} from "@orvlet/shared/ag-ui";
import { ExternalAgentError } from "./errors.js";
import type { ExternalAgentLogger } from "./acp-connection.js";
import { AguiRunTranslator, type AguiStateMirror, type AguiWireSink } from "./agui-wire.js";

/** No response headers within this window → `timeout` (specs/ag-ui-agents.md, "Transport"). */
export const AGUI_HEADERS_TIMEOUT_MS = 30_000;
/** Invalid events, sequence violations and oversized frames reported before the run fails. */
export const AGUI_MAX_INVALID_EVENTS = 20;
/** How many of those problems are described individually before the summary count. */
export const AGUI_INVALID_DETAIL_NOTICES = 5;
/** Total bytes of one run's response before the run fails as a protocol error. */
export const AGUI_MAX_RUN_CHARS = 64 * 1024 * 1024;

export interface AguiExternalAgentOptions {
  binding: ExternalAgentBindingData;
  workspacePath: string;
  /** The loopback endpoint; anything else makes the port refuse to exist. */
  endpoint: string;
  logger?: ExternalAgentLogger;
  /** Tests only. */
  headersTimeoutMs?: number;
}

export class AguiExternalAgent implements ExternalAgentPort {
  private state: ExternalAgentBindingData;
  private closed = false;
  private active: AbortController | undefined;
  /** The task's AG-UI state mirror, shared across turns (specs/ag-ui-agents.md, "State"). */
  private readonly mirror: AguiStateMirror = { state: undefined };

  constructor(private readonly options: AguiExternalAgentOptions) {
    const check = validateAguiEndpoint(options.endpoint);
    if (!check.ok) throw new ExternalAgentError("agent_error", check.message);
    this.state = { ...options.binding };
  }

  get agentId(): string {
    return this.state.agentId;
  }

  get title(): string {
    return this.state.title;
  }

  capabilities(): AiCapabilities {
    return aguiAgentCapabilities();
  }

  binding(): ExternalAgentBindingData {
    return { ...this.state };
  }

  /**
   * The endpoint owns its own process and directory: Orvlet reports the workspace path as the run's
   * working directory and never creates a worktree for an agent it does not start.
   */
  async prepareWorkingDirectory(_signal: AbortSignal): Promise<ExternalAgentWorkingDirectory> {
    if (this.state.useWorktree || this.state.worktree) {
      throw new ExternalAgentError(
        "worktree",
        `An AG-UI endpoint runs in its own directory; a worktree cannot be used for ${this.title}. Turn off "Use a separate worktree".`,
      );
    }
    this.state.cwd = this.options.workspacePath;
    return { cwd: this.options.workspacePath, createdWorktree: false };
  }

  async runTurn(input: {
    prompt: ExternalAgentPromptBlock[];
    cwd: string;
    signal: AbortSignal;
    handlers: ExternalAgentTurnHandlers;
    onSessionReady?(binding: ExternalAgentBindingData): Promise<void>;
  }): Promise<ExternalAgentTurnResult> {
    if (this.closed) throw new ExternalAgentError("crashed", `${this.title} was stopped for this task.`);
    // Defense in depth: the loopback rule is re-checked before every request.
    const endpoint = validateAguiEndpoint(this.options.endpoint);
    if (!endpoint.ok) throw new ExternalAgentError("agent_error", endpoint.message);
    if (input.signal.aborted) return { stopReason: "cancelled" };

    const threadId = this.state.aguiThreadId ?? `thr_${randomUUID()}`;
    const runId = `run_${randomUUID()}`;
    this.state.aguiThreadId = threadId;
    this.state.cwd = input.cwd;
    // Durable thread identity before the run goes out, exactly as ACP saves its session id first.
    if (input.onSessionReady) {
      try {
        await input.onSessionReady(this.binding());
      } catch (cause) {
        throw Object.assign(
          new ExternalAgentError("agent_error", `${this.title}: No run was sent because its thread identity was not saved.`),
          { cause },
        );
      }
    }

    const body = this.runInput(threadId, runId, input.prompt, input.cwd);
    const controller = new AbortController();
    this.active = controller;
    const onAbort = () => controller.abort();
    input.signal.addEventListener("abort", onAbort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.options.headersTimeoutMs ?? AGUI_HEADERS_TIMEOUT_MS);

    try {
      let response: Response;
      try {
        response = await fetch(this.options.endpoint, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "text/event-stream" },
          body: JSON.stringify(body),
          redirect: "manual", // a loopback endpoint must not bounce the prompt elsewhere
          signal: controller.signal,
        });
      } catch (error) {
        if (timedOut) {
          throw new ExternalAgentError(
            "timeout",
            `${this.title} did not answer within ${Math.round((this.options.headersTimeoutMs ?? AGUI_HEADERS_TIMEOUT_MS) / 1000)} seconds.`,
          );
        }
        if (input.signal.aborted || this.closed) return { stopReason: "cancelled" };
        throw this.connectionError(error);
      }
      return await this.consume(response, input.handlers, runId, threadId, input.signal);
    } finally {
      clearTimeout(timer);
      input.signal.removeEventListener("abort", onAbort);
      if (this.active === controller) this.active = undefined;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.active?.abort();
  }

  /** The `RunAgentInput` for one turn (specs/ag-ui-agents.md, "Transport"). */
  private runInput(
    threadId: string,
    runId: string,
    prompt: readonly ExternalAgentPromptBlock[],
    cwd: string,
  ): Record<string, unknown> {
    const parts = prompt.map((block) =>
      block.type === "text"
        ? { type: "text", text: block.text }
        : { type: "image", source: { type: "data", value: block.data, mimeType: block.mimeType } },
    );
    return {
      protocolVersion: "1.0",
      threadId,
      runId,
      messages: [{ id: `msg_${randomUUID()}`, role: "user", content: parts }],
      context: [{ description: "Working directory", value: cwd }],
      ...(this.mirror.state !== undefined ? { state: this.mirror.state } : {}),
    };
  }

  private connectionError(error: unknown): ExternalAgentError {
    const code = (error as { cause?: { code?: string } })?.cause?.code;
    const unreachable =
      code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "EHOSTUNREACH" || code === "ENETUNREACH" || code === "ECONNRESET";
    if (unreachable) {
      return new ExternalAgentError(
        "agent_error",
        `Could not reach the AG-UI agent at ${describeAguiEndpoint(this.options.endpoint)}. Is it running?`,
      );
    }
    return new ExternalAgentError(
      "agent_error",
      `${this.title}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  /** Reads the SSE response, validates every event, and returns the run's result. */
  private async consume(
    response: Response,
    handlers: ExternalAgentTurnHandlers,
    runId: string,
    threadId: string,
    signal: AbortSignal,
  ): Promise<ExternalAgentTurnResult> {
    const where = describeAguiEndpoint(this.options.endpoint);
    if (response.status >= 300 && response.status < 400) {
      throw new ExternalAgentError(
        "protocol",
        `${this.title} at ${where} redirected the run (HTTP ${response.status}); Orvlet does not follow redirects from an AG-UI endpoint.`,
      );
    }
    if (response.status === 401 || response.status === 403) {
      throw new ExternalAgentError(
        "auth_required",
        `The AG-UI agent at ${where} rejected the run (HTTP ${response.status}). Check the endpoint's configuration; Orvlet does not sign in for other agents.`,
      );
    }
    if (!response.ok) {
      throw new ExternalAgentError(
        "agent_error",
        `The AG-UI agent at ${where} answered HTTP ${response.status} instead of an event stream.`,
      );
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("text/event-stream")) {
      throw new ExternalAgentError(
        "protocol",
        `${this.title} answered with Content-Type ${contentType || "(none)"} instead of an event stream.`,
      );
    }
    if (!response.body) {
      throw new ExternalAgentError("protocol", `${this.title} answered without an event stream.`);
    }

    let invalid = 0;
    let detailed = 0;
    const sink: AguiWireSink = {
      update: (update) => handlers.onUpdate(update),
      notice: (message) => handlers.onNotice(message),
      report: (problem) => {
        invalid += 1;
        if (detailed < AGUI_INVALID_DETAIL_NOTICES) {
          detailed += 1;
          handlers.onNotice(`Ignored an invalid AG-UI event: ${problem}.`);
        }
        this.options.logger?.warn("Invalid AG-UI event ignored", {
          agentId: this.agentId,
          problem,
          count: invalid,
        });
        if (invalid > AGUI_MAX_INVALID_EVENTS) {
          throw new ExternalAgentError(
            "protocol",
            `${this.title} sent more than ${AGUI_MAX_INVALID_EVENTS} invalid events; the run was stopped.`,
          );
        }
      },
    };
    const translator = new AguiRunTranslator(runId, this.title, this.mirror, sink);
    const summarizeInvalid = () => {
      if (invalid > detailed) {
        handlers.onNotice(`${this.title} sent ${invalid} invalid AG-UI events in total; ${detailed} are described above.`);
      }
    };

    const parser = createAguiSseParser();
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    let result: ExternalAgentTurnResult | undefined;
    const handle = (frames: AguiSseFrame[]): boolean => {
      for (const frame of frames) {
        if (frame.kind === "oversized") {
          sink.report("a frame larger than 8 MiB");
          continue;
        }
        const parsed = this.decodeEvent(frame.data);
        if (!parsed.ok) {
          sink.report(parsed.problem);
          continue;
        }
        const terminal = translator.accept(parsed.event);
        if (terminal) {
          result = terminal;
          return true;
        }
      }
      return false;
    };

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > AGUI_MAX_RUN_CHARS) {
          throw new ExternalAgentError(
            "protocol",
            `${this.title} sent more than ${Math.round(AGUI_MAX_RUN_CHARS / (1024 * 1024))} MiB of events; the run was stopped.`,
          );
        }
        const stop = handle(parser.push(decoder.decode(value, { stream: true })));
        if (stop) {
          await reader.cancel().catch(() => undefined);
          break;
        }
      }
      if (!result) handle(parser.end());
    } catch (error) {
      if (error instanceof ExternalAgentError) {
        summarizeInvalid();
        throw error;
      }
      if (signal.aborted || this.closed) return { stopReason: "cancelled" };
      throw this.connectionError(error);
    }

    if (result) {
      summarizeInvalid();
      return result;
    }
    summarizeInvalid();
    // The stream is closed without a terminal event: truncated, or never started at all.
    throw new ExternalAgentError(
      "protocol",
      translator.awaitingStart
        ? `${this.title} never started the run Orvlet requested (run ${runId}, thread ${threadId}).`
        : `${this.title} ended the event stream before the run finished.`,
    );
  }

  /** JSON → schema validation; the payload itself is never echoed into the problem text. */
  private decodeEvent(data: string): { ok: true; event: AguiEvent } | { ok: false; problem: string } {
    let raw: unknown;
    try {
      raw = JSON.parse(data);
    } catch {
      return { ok: false, problem: "a payload that is not JSON" };
    }
    const parsed = parseAguiEvent(raw);
    if (!parsed.ok || !parsed.event) {
      return { ok: false, problem: parsed.problem ? `an event that fails the AG-UI 1.0 schema (${parsed.problem})` : "an event that fails the AG-UI 1.0 schema" };
    }
    return { ok: true, event: parsed.event };
  }
}
