import type { ShellEnvironmentPolicy } from "@orvlet/shared/shell-environment";
import { CommandSandboxSettingsStore } from "../sandbox/settings-store.js";
import type { McpServerConfig, McpServerStatus, McpToolDescriptor } from "@orvlet/contracts";
import type { McpServerRecord } from "./adapter-types.js";
import { McpAdapterOwner } from "./adapter-owner.js";

export abstract class McpAdapterStatus extends McpAdapterOwner {
  protected override sandboxStore(): CommandSandboxSettingsStore {
    this.commandSandboxStore ??= new CommandSandboxSettingsStore({
      ...(this.env ? { env: this.env } : {}),
      ...(this.commandSandboxSettingsPath ? { settingsPath: this.commandSandboxSettingsPath } : {}),
    });
    return this.commandSandboxStore;
  }

  /** The workspace's shell environment policy for a stdio server (specs/shell-environment-policy.md). */
  protected override async resolveEnvironmentPolicy(workingDirectory?: string): Promise<ShellEnvironmentPolicy> {
    const root = workingDirectory ?? this.workingDirectory;
    return this.sandboxStore().resolveEnvironmentPolicy({
      ...(root ? { workspaceRoot: root } : {}),
      ...(this.workspaceIdentity ? { workspaceIdentity: this.workspaceIdentity } : {}),
    });
  }

  protected override nextConnectionGeneration(name: string): number {
    const generation = (this.connectionGenerations.get(name) ?? 0) + 1;
    this.connectionGenerations.set(name, generation);
    return generation;
  }

  protected override isCurrentConnection(name: string, generation: number): boolean {
    return this.connectionGenerations.get(name) === generation;
  }

  protected override updateCurrentRecord(
    name: string,
    generation: number,
    patch: Partial<Pick<McpServerRecord, "client" | "transport">>,
  ): void {
    if (!this.isCurrentConnection(name, generation)) return;
    const record = this.records.get(name);
    if (!record) return;
    Object.assign(record, patch);
  }

  protected override updateCurrentRecordStatus(
    name: string,
    generation: number,
    patch: Partial<McpServerStatus>,
  ): void {
    if (!this.isCurrentConnection(name, generation)) return;
    const record = this.records.get(name);
    if (!record) return;
    record.status = {
      ...record.status,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
  }

  protected override createStatus(
    config: McpServerConfig,
    status: McpServerStatus["status"],
    extra: {
      authorization?: McpServerStatus["authorization"];
      error?: string;
      failureKind?: McpServerStatus["failureKind"];
      protocolEra?: McpServerStatus["protocolEra"];
      serverRequestId?: string;
      stderrTail?: string;
      toolCount?: number;
      hiddenToolCount?: number;
    } = {},
  ): McpServerStatus {
    return {
      status,
      transport: config.type,
      toolCount: extra.toolCount ?? 0,
      ...(extra.hiddenToolCount ? { hiddenToolCount: extra.hiddenToolCount } : {}),
      updatedAt: new Date().toISOString(),
      authorization: extra.authorization,
      error: extra.error,
      failureKind: extra.failureKind,
      protocolEra: extra.protocolEra,
      serverRequestId: extra.serverRequestId,
      ...(extra.stderrTail ? { stderrTail: extra.stderrTail } : {}),
    };
  }  override async status(): Promise<Record<string, McpServerStatus>> {
    return Object.fromEntries(
      Array.from(this.records.entries()).map(([name, record]) => [name, record.status]),
    );
  }

  // The HTTP/SSE MCP service does not emit onclose when stopped (there is no persistent stream; the record will remain stopped for a long time
  // connected; the page that is updated is this "silent death" old snapshot, and it looks like the upgrade button does not work.
  // ping is the basic MCP method; using it demonstrates that the transport is alive.
  override async listTools(): Promise<McpToolDescriptor[]> {
    return Array.from(this.records.values()).flatMap((record) => record.tools);
  }

  override async listResourceServers(): Promise<string[]> {
    return [...this.records.entries()]
      .filter(([, record]) => record.resources === true && record.client && record.status.status === "connected")
      .map(([name]) => name);
  }

  /** `resources/list` and `resources/templates/list` (specs/mcp-resources.md). */

}
