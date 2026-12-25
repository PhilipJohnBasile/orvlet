// `ui/request-display-mode` for MCP Apps: full screen (row 1538) and the floating panel (row 1961).
import { parseMcpAppDisplayModeRequest } from "./mcpAppHostCapabilities.js";
import type {
  McpAppDisplayMode,
  McpAppNegotiatedContext,
  McpAppPromptAnswer,
  McpAppRequestId,
} from "./mcpAppNegotiatedTypes.js";

const WORDS: Record<McpAppDisplayMode, string> = { inline: "inline", fullscreen: "full screen", pip: "in its floating panel" };
const LABELS = { fullscreen: "Full screen", pip: "The floating panel" } as const;

export class McpAppDisplayHandlers {
  private mode: McpAppDisplayMode = "inline";
  private pending = false;

  constructor(
    private readonly context: McpAppNegotiatedContext,
    private readonly guard: { blocked(): string | null; declined(): void },
  ) {}

  get current(): McpAppDisplayMode {
    return this.mode;
  }

  async handle(id: McpAppRequestId, params: Record<string, unknown>): Promise<void> {
    const parsed = parseMcpAppDisplayModeRequest(params);
    if (!parsed.ok) {
      this.context.fail(id, "invalidParams", parsed.message);
      return;
    }
    const reply = () => {
      if (!this.context.isClosed()) this.context.reply(id, { mode: this.mode });
    };
    const requested = parsed.value;
    const ports = this.context.ports;
    if (requested === "inline") {
      if (this.mode !== "inline") this.set("inline");
      reply();
      return;
    }
    const port = requested === "pip" ? ports?.pip : requested === "fullscreen" ? ports?.fullscreen : undefined;
    if ((requested !== "fullscreen" && requested !== "pip") || !port || !ports) {
      ports?.notice({
        capability: "display",
        message:
          requested === "pip"
            ? `${this.context.serverName} asked for picture-in-picture display, which Orvlet does not support here (it needs an app opened from a task); the app stays ${WORDS[this.mode]}.`
            : `${this.context.serverName} asked for the display mode "${requested.slice(0, 32)}", which Orvlet does not support.`,
      });
      reply();
      return;
    }
    if (this.mode === requested || this.pending) {
      reply();
      return;
    }
    const { serverName } = this.context;
    const label = LABELS[requested];
    const stays = () => `${serverName}'s app stays ${WORDS[this.mode]}`;
    const blocked = this.guard.blocked();
    if (blocked) {
      ports.notice({ capability: "display", message: `${label} was not asked: ${blocked}; ${stays()}.` });
      reply();
      return;
    }
    this.pending = true;
    let answer: McpAppPromptAnswer = "declined";
    try {
      answer = await port.confirm();
    } finally {
      this.pending = false;
    }
    if (this.context.isClosed()) return;
    if (answer === "allowed") this.set(requested);
    else if (answer === "busy") {
      ports.notice({ capability: "display", message: `${label} was not asked: another Orvlet prompt was open, so nothing was asked; ${stays()}.` });
    } else {
      this.guard.declined();
      ports.notice({ capability: "display", message: `${label} was declined; ${stays()}.` });
    }
    reply();
  }

  set(mode: McpAppDisplayMode): void {
    const ports = this.context.ports;
    const previous = this.mode;
    this.mode = mode;
    if (previous === "fullscreen") ports?.fullscreen?.apply("inline");
    else if (previous === "pip") ports?.pip?.apply("inline");
    if (mode === "fullscreen") ports?.fullscreen?.apply("fullscreen");
    else if (mode === "pip") ports?.pip?.apply("pip");
    this.context.notify("ui/notifications/host-context-changed", { displayMode: mode });
  }

  /** The user returned or closed the floating panel: the app is told, nothing is applied. */
  hostEndedPip(): void {
    if (this.context.isClosed() || this.mode !== "pip") return;
    this.mode = "inline";
    this.context.notify("ui/notifications/host-context-changed", { displayMode: "inline" });
  }
}
