// Native Pi session operations over the owning PiSession's existing RPC channel. No session store.
import { asRecord } from "./acp-wire.js";
import { ExternalAgentError } from "./errors.js";

type Identity = { sessionId: string; sessionFile: string };
const text = (value: unknown) => typeof value === "string" && value.length > 0 ? value : undefined;

export class PiNativeSessions {
  constructor(
    private readonly command: (body: Record<string, unknown>) => Promise<Record<string, unknown>>,
    private readonly close: () => Promise<void>,
    private readonly title: () => string,
  ) {}

  private async state(): Promise<Identity> {
    const response = await this.command({ type: "get_state" });
    const state = asRecord(response.data);
    const sessionId = text(state.sessionId);
    const sessionFile = text(state.sessionFile);
    if (response.success !== true || !sessionId || !sessionFile) {
      throw new ExternalAgentError("protocol", `${this.title()} did not report its native session identity and file.`);
    }
    return { sessionId, sessionFile };
  }

  private async operation(body: Record<string, unknown>): Promise<void> {
    const response = await this.command(body);
    if (response.success !== true || asRecord(response.data).cancelled !== false) {
      throw new ExternalAgentError("protocol", `${this.title()} did not complete ${String(body.type)}: ${text(response.error) ?? "cancelled or invalid response"}.`);
    }
  }

  async fork(): Promise<{ sessionId: string; parentSessionId: string }> {
    const parent = await this.state();
    try {
      await this.operation({ type: "clone" });
      const child = await this.state();
      if (child.sessionId === parent.sessionId) throw new ExternalAgentError("protocol", `${this.title()} did not create a distinct native session.`);
      // The mutating command is contained too: an ambiguous response cannot leave this owner reusable.
      await this.operation({ type: "switch_session", sessionPath: parent.sessionFile });
      const restored = await this.state();
      if (restored.sessionId !== parent.sessionId || restored.sessionFile !== parent.sessionFile) {
        throw new ExternalAgentError("protocol", `${this.title()} did not restore the parent session.`);
      }
      return { sessionId: child.sessionId, parentSessionId: parent.sessionId };
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async reset(): Promise<{ sessionId: string }> {
    try {
      await this.operation({ type: "new_session" });
      const state = await this.state();
      return { sessionId: state.sessionId };
    } catch (error) {
      await this.close();
      throw error;
    }
  }
}

/** Reapply retained choices and read actual native state before the owner publishes a reset identity. */
export async function restorePiResetOptions(
  command: (body: Record<string, unknown>) => Promise<Record<string, unknown>>,
  retained: Record<string, string>,
  sessionId: string,
  title: string,
): Promise<Record<string, unknown>> {
  if (retained.model) {
    const slash = retained.model.indexOf("/");
    if (slash <= 0) throw new ExternalAgentError("protocol", `${title}'s retained model identity is invalid.`);
    const result = await command({ type: "set_model", provider: retained.model.slice(0, slash), modelId: retained.model.slice(slash + 1) });
    if (result.success !== true) throw new ExternalAgentError("protocol", `${title} did not restore the retained model after reset.`);
  }
  if (retained.thinking) {
    const result = await command({ type: "set_thinking_level", level: retained.thinking });
    if (result.success !== true) throw new ExternalAgentError("protocol", `${title} did not restore the retained thinking level after reset.`);
  }
  const response = await command({ type: "get_state" });
  const state = asRecord(response.data);
  const model = asRecord(state.model);
  if (response.success !== true || state.sessionId !== sessionId
    || (retained.model && `${String(model.provider)}/${String(model.id)}` !== retained.model)
    || (retained.thinking && state.thinkingLevel !== retained.thinking)) {
    throw new ExternalAgentError("protocol", `${title}'s native state did not match the retained choices after reset.`);
  }
  return state;
}
