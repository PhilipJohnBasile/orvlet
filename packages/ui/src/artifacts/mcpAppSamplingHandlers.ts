/**
 * The sampling handler of the MCP Apps bridge (specs/mcp-apps.md, "Sampling and
 * page-registered tools", row 1621), delegated from `McpAppNegotiatedHandlers`. A request is
 * validated, approved by the user under the shared prompt rules, and only then sent to the
 * task's model through the port; every refusal answers the app with a plain reason and the
 * model is never called unapproved.
 */
import {
  MCP_APP_SAMPLING_LIMITS,
  buildSamplingResult,
  parseMcpAppSamplingRequest,
  summarizeSamplingRequest,
  type McpAppSamplingRequest,
} from "./mcpAppSampling.js";
import type {
  McpAppCapabilityNotice,
  McpAppNegotiatedErrorKind,
  McpAppNegotiatedPorts,
  McpAppPromptAnswer,
} from "./mcpAppNegotiatedHandlers.js";

type RequestId = string | number | undefined;
type SamplingPort = NonNullable<McpAppNegotiatedPorts["sampling"]>;

const SAMPLING_WINDOW_MS = 60_000;
const SAMPLING_MAX_CALLS = 5;

export interface McpAppSamplingHandlerContext {
  serverName: string;
  port: SamplingPort;
  reply(id: RequestId, result: unknown): void;
  fail(id: RequestId, kind: McpAppNegotiatedErrorKind, message: string): void;
  notice(notice: McpAppCapabilityNotice): void;
  isClosed(): boolean;
  /** Ends full screen so Orvlet's approval question is visible. */
  exitFullscreenForPrompt(): void;
  /** The shared prompt back-off (cooldown and decline cap) for the "sampling" kind. */
  promptBlocked(): string | null;
  recordDecline(): void;
  now(): number;
}

export class McpAppSamplingHandlers {
  private inFlight = false;
  private readonly callTimes: number[] = [];

  constructor(private readonly context: McpAppSamplingHandlerContext) {}

  async handle(id: RequestId, params: Record<string, unknown>): Promise<void> {
    const { serverName } = this.context;
    const parsed = parseMcpAppSamplingRequest(params);
    if (!parsed.ok) {
      this.context.notice({
        capability: "sampling",
        message: `${serverName} sent a model request that was refused: ${parsed.message}.`,
      });
      this.context.fail(id, "invalidParams", parsed.message);
      return;
    }
    if (this.inFlight) {
      this.context.fail(id, "rateLimited", "Another model request from this app is still running");
      return;
    }
    if (!this.admit()) {
      this.context.notice({
        capability: "sampling",
        message: `${serverName} asked the model too often; the request was refused.`,
      });
      this.context.fail(id, "rateLimited", "Too many model requests from this app");
      return;
    }
    const blocked = this.context.promptBlocked();
    if (blocked) {
      this.context.notice({
        capability: "sampling",
        message: `A model request from ${serverName} was not asked: ${blocked}.`,
      });
      this.context.fail(id, "denied", "Orvlet did not ask the user about this model request");
      return;
    }
    this.context.exitFullscreenForPrompt();
    this.inFlight = true;
    try {
      const answer = await this.ask(id, parsed.value);
      if (answer === null) return;
      await this.run(id, parsed.value);
    } finally {
      this.inFlight = false;
    }
  }

  /** The user's answer, or null when the request was already answered (or the mount closed). */
  private async ask(id: RequestId, request: McpAppSamplingRequest): Promise<"allowed" | null> {
    const { serverName } = this.context;
    let answer: McpAppPromptAnswer;
    try {
      answer = await this.context.port.confirm(summarizeSamplingRequest({ serverName, request }));
    } catch {
      answer = "declined";
    }
    if (this.context.isClosed()) return null;
    if (answer === "allowed") return "allowed";
    if (answer === "declined") this.context.recordDecline();
    this.context.notice({
      capability: "sampling",
      message:
        answer === "busy"
          ? `A model request from ${serverName} was not asked: another Orvlet prompt was open, so nothing was asked.`
          : `You declined ${serverName}'s model request; nothing was sent to the model.`,
    });
    this.context.fail(
      id,
      "denied",
      answer === "busy" ? "The user was not asked about this model request" : "The user did not allow this model request",
    );
    return null;
  }

  private async run(id: RequestId, request: McpAppSamplingRequest): Promise<void> {
    const { serverName } = this.context;
    const outcome = await this.context.port.sample(request).catch((error: unknown) => ({
      error: error instanceof Error ? error.message : "The model request failed",
    }));
    if (this.context.isClosed()) return;
    if ("error" in outcome) {
      this.context.notice({
        capability: "sampling",
        message: `A model request from ${serverName} was not answered: ${outcome.error}.`,
      });
      this.context.fail(id, "denied", outcome.error);
      return;
    }
    if (outcome.text.length > MCP_APP_SAMPLING_LIMITS.maxResultCharacters) {
      this.context.notice({
        capability: "sampling",
        message: `The model's answer to ${serverName} was too large to hand to the app.`,
      });
      this.context.fail(id, "denied", "The model's answer was too large to return");
      return;
    }
    this.context.reply(id, buildSamplingResult(outcome.model, outcome.text));
  }

  private admit(): boolean {
    const now = this.context.now();
    while (this.callTimes.length > 0 && now - this.callTimes[0]! >= SAMPLING_WINDOW_MS) this.callTimes.shift();
    if (this.callTimes.length >= SAMPLING_MAX_CALLS) return false;
    this.callTimes.push(now);
    return true;
  }
}
