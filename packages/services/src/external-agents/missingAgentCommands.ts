// Keep only command names from the last visible catalog. A PATH change never starts an agent,
// reads its secrets, or runs version checks. Consumers reread their own Host's catalog on change.
import { Emitter } from "@orvlet/rpc";
import { BUILT_IN_EXTERNAL_AGENTS, type ExternalAgentListItem } from "@orvlet/shared/external-agents";
import { findExecutableOnPath, type ExternalAgentLookupEnv } from "@orvlet/shared/external-agents-node";

const builtIns = new Map(BUILT_IN_EXTERNAL_AGENTS.map((entry) => [entry.id, entry.candidates]));

export class MissingAgentCommands {
  private readonly changes = new Emitter<void>();
  readonly onDidChangeAvailability = this.changes.event;
  private missing = new Set<string>();
  private generation = 0;
  private disposed = false;
  private reading = false;
  private pending = false;
  private checking?: Promise<void>;

  constructor(
    private readonly env: () => ExternalAgentLookupEnv,
    private readonly find = findExecutableOnPath,
  ) {}

  dispose(): void {
    this.disposed = true;
    this.generation++;
    this.pending = false;
    this.missing.clear();
    this.changes.dispose();
  }

  // A change delivered during the initial filesystem scan is replayed against its final result.
  async observe<T extends { agents: readonly ExternalAgentListItem[] }>(load: () => Promise<T>): Promise<T> {
    if (this.disposed) return load();
    const generation = ++this.generation;
    this.reading = true;
    try {
      const result = await load();
      if (generation !== this.generation) return result;
      const missing = new Set<string>();
      for (const agent of result.agents) {
        if (agent.installed || agent.disabled || agent.blockedReason || agent.endpoint || agent.accountConflict) continue;
        if (agent.source === "custom" && agent.command) missing.add(agent.command);
        // A named instance inherits all candidates of its integration.
        const integration = agent.source === "builtIn" ? agent.id : agent.integration;
        if (integration) {
          for (const candidate of builtIns.get(integration) ?? []) missing.add(candidate.command);
        }
      }
      this.missing = missing;
      return result;
    } finally {
      if (generation === this.generation) {
        this.reading = false;
        if (this.pending) void this.refresh();
      }
    }
  }

  refresh(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.pending = true;
    if (this.reading) return Promise.resolve();
    if (!this.checking) {
      this.checking = this.drain().finally(() => {
        this.checking = undefined;
        if (this.pending && !this.reading) void this.refresh();
      });
    }
    return this.checking;
  }

  private async drain(): Promise<void> {
    while (this.pending && !this.reading) {
      this.pending = false;
      const generation = this.generation;
      const path = this.env().PATH ?? "";
      const available: string[] = [];
      for (const command of this.missing) {
        const found = await this.find(command, { PATH: path }).catch(() => null);
        if (this.disposed) return;
        if (generation !== this.generation || (this.env().PATH ?? "") !== path) {
          this.pending = true;
          break;
        }
        if (found) available.push(command);
      }
      if (available.length && generation === this.generation && (this.env().PATH ?? "") === path) {
        for (const command of available) this.missing.delete(command);
        this.changes.fire();
      }
    }
  }
}
