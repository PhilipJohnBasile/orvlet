// Options (model, effort) and commands of a native-protocol session, plus the shared way a driver
// exposes them (specs/external-agents.md, "Session options"). Drivers fill this from their own catalog
// and capability probe; nothing is invented, and a control the selected model does not support is absent.
import type { ExternalAgentCommandInfo, ExternalAgentOption, ExternalAgentSessionOptions } from "@orvlet/contracts";

export class NativeOptionsState {
  private options: ExternalAgentOption[] = [];
  private commands: ExternalAgentCommandInfo[] = [];
  private readonly listeners = new Set<() => void>();

  snapshot(): ExternalAgentSessionOptions {
    return { options: this.options.map((option) => ({ ...option })), commands: [...this.commands] };
  }

  replace(options: ExternalAgentOption[], commands?: ExternalAgentCommandInfo[]): void {
    this.options = options;
    if (commands) this.commands = commands;
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // A listener failure must not break the session.
      }
    }
  }

  value(optionId: string): string | undefined {
    return this.options.find((option) => option.id === optionId)?.currentValue;
  }

  find(optionId: string): ExternalAgentOption | undefined {
    return this.options.find((option) => option.id === optionId);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

/** The optional option surface of a native session (implemented by drivers whose tool reports a catalog). */
export interface NativeOptionSurface {
  readonly optionState: NativeOptionsState;
  /** Applies a choice. `restart: true` when the tool only reads it at start (the agent restarts and resumes). */
  setOption(optionId: string, value: string): Promise<{ restart?: boolean }>;
}
