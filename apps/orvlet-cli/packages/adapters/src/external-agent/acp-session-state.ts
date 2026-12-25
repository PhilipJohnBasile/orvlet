// The options (models, modes, configuration) and commands of one open ACP session, kept current by
// the agent's own updates (specs/external-agents.md, "Session options"). Pure state plus the three
// set-requests; the connection owns the peer.
import type { ExternalAgentCommandInfo, ExternalAgentOption } from "@orvlet/contracts";
import { ACP_MODE_OPTION_ID, ACP_MODEL_OPTION_ID, availableCommandsOf, configOptionsWithTypes, sessionOptionsAndLegacyIds } from "./acp-options-wire.js";
import { asRecord } from "./acp-wire.js";
import { resolveBooleanWireValue } from "./antigravity-acp-helpers.js";
import { ExternalAgentError } from "./errors.js";
import type { JsonRpcPeer } from "./json-rpc-peer.js";

const REQUEST_TIMEOUT_MS = 120_000;

export class AcpSessionState {
  private options: ExternalAgentOption[] = [];
  /** Options synthesized from the legacy `models`/`modes` lists; only they use set_model/set_mode. */
  private legacyIds = new Set<string>();
  /** Config option IDs that expect native boolean values on `session/set_config_option`. */
  private booleanIds = new Set<string>();
  private commands: ExternalAgentCommandInfo[] = [];
  private readonly listeners = new Set<() => void>();

  constructor(private readonly title: string) {}

  snapshot(): { options: ExternalAgentOption[]; commands: ExternalAgentCommandInfo[] } {
    return { options: this.options.map((option) => ({ ...option })), commands: [...this.commands] };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  replace(options: ExternalAgentOption[]): void {
    this.options = options;
    this.notify();
  }

  /** A `session/new` / `session/load` result, remembering which options came from the legacy lists. */
  replaceFromSessionResult(result: unknown, buffered: readonly Record<string, unknown>[] = []): void {
    const { options, legacyIds, booleanIds } = sessionOptionsAndLegacyIds(result);
    this.legacyIds = new Set(legacyIds);
    this.booleanIds = new Set(booleanIds);
    this.options = options;
    this.commands = availableCommandsOf(asRecord(result));
    for (const update of buffered) this.onUpdate(update, false);
    this.notify();
  }

  /** Opening or replacing a session clears the previous session's options and commands (row 3096). */
  reset(): void {
    if (this.options.length === 0 && this.commands.length === 0) return;
    this.options = [];
    this.legacyIds = new Set();
    this.booleanIds = new Set();
    this.commands = [];
    this.notify();
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // A listener failure must not break the connection.
      }
    }
  }

  /**
   * Handles `config_option_update`, `current_mode_update` and `available_commands_update`. Returns true
   * when the update was fully handled here (no notice row is shown for it).
   */
  onUpdate(update: Record<string, unknown>, publish = true): boolean {
    switch (update.sessionUpdate) {
      case "config_option_update": {
        const parsed = configOptionsWithTypes(update.configOptions);
        if (Array.isArray(update.configOptions)) {
          this.booleanIds = new Set(parsed.booleanIds);
          const legacy = this.options.filter((option) => this.legacyIds.has(option.id));
          this.options = [...parsed.options, ...legacy.filter((option) => !parsed.options.some((n) => n.category === option.category))];
          if (publish) this.notify();
        }
        return true;
      }
      case "current_mode_update": {
        const mode = typeof update.currentModeId === "string" ? update.currentModeId : undefined;
        if (mode) {
          this.options = this.options.map((option) => (option.category === "mode" ? { ...option, currentValue: mode } : option));
          if (publish) this.notify();
        }
        return false;
      }
      case "available_commands_update":
        this.commands = availableCommandsOf(update);
        if (publish) this.notify();
        return true;
      default:
        return false;
    }
  }

  /** `session/set_config_option`, or `session/set_model` / `session/set_mode` for the legacy lists. */
  async setOption(peer: JsonRpcPeer, sessionId: string, optionId: string, value: string): Promise<void> {
    const option = this.options.find((candidate) => candidate.id === optionId);
    if (!option) throw new ExternalAgentError("protocol", `${this.title} offers no option named ${optionId}.`);
    if (!option.allowCustom && !option.values.some((candidate) => candidate.id === value)) {
      throw new ExternalAgentError("protocol", `${this.title} does not offer the value ${value} for ${option.name}.`);
    }
    if (optionId === ACP_MODEL_OPTION_ID && this.legacyIds.has(optionId)) {
      await peer.request("session/set_model", { sessionId, modelId: value }, { timeoutMs: REQUEST_TIMEOUT_MS });
    } else if (optionId === ACP_MODE_OPTION_ID && this.legacyIds.has(optionId)) {
      await peer.request("session/set_mode", { sessionId, modeId: value }, { timeoutMs: REQUEST_TIMEOUT_MS });
    } else {
      const wireValue = resolveBooleanWireValue(this.booleanIds.has(optionId), value);
      const result = await peer.request("session/set_config_option", { sessionId, configId: optionId, value: wireValue }, { timeoutMs: REQUEST_TIMEOUT_MS });
      const returned = configOptionsWithTypes(asRecord(result).configOptions);
      if (Array.isArray(asRecord(result).configOptions)) {
        this.booleanIds = new Set(returned.booleanIds);
        // The legacy model and mode lists are not in `configOptions`; keep them like a config_option_update does.
        const legacy = this.options.filter((candidate) => this.legacyIds.has(candidate.id));
        this.replace([...returned.options, ...legacy.filter((l) => !returned.options.some((n) => n.category === l.category))]);
        return;
      }
    }
    this.replace(this.options.map((candidate) => (candidate.id === optionId ? { ...candidate, currentValue: value } : candidate)));
  }
}
