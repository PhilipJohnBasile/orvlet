// Process-wide pool of language servers, shared by every session through leases (specs/lsp.md).

import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { Logger, LspWorkspaceRef } from "@orvlet/contracts";
import { BUILTIN_LSP_SERVERS, ExecutableLocator } from "./builtin-servers.js";
import type { SpawnProcess } from "./client.js";
import {
  builtinLayer,
  configFileStamp,
  mergeLspLayers,
  projectLspConfigPath,
  readLspConfigFile,
  readPluginLspLayer,
  type LspConfigLayer,
  type LspPluginSource,
  type LspServerSpec,
} from "./config.js";
import { LspToolLease } from "./lease.js";
import type { LspSpawnSandboxPolicy } from "./launch.js";
import { ServerSlot } from "./server-slot.js";
import { CommandSandboxSettingsStore } from "../sandbox/settings-store.js";

const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const IDLE_SWEEP_MS = 30_000;

export interface LspServerPoolOptions {
  /** User configuration file, normally `<storage root>/lsp.json`. */
  userConfigPath: string;
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
  /** Replaces the well-known extra binary directories (tests). */
  searchDirectories?: readonly string[];
  spawnProcess?: SpawnProcess;
  idleTimeoutMs?: number;
  requestTimeoutMs?: number;
  backoffBaseMs?: number;
  /**
   * Folder trust (specs/lsp.md, "Folder trust"): servers run project code, so none starts, and a
   * running one is stopped, unless this answers true. Absent: every folder is allowed (tests).
   */
  isWorkspaceTrusted?: (workspace: LspWorkspaceRef) => Promise<boolean>;
  /** Test seam: overrides `~/.orvlet/cli/command-sandbox.json` for denyRead, guard opt-out and env policy. */
  commandSandboxSettingsPath?: string;
  /** Platform override for tests. */
  platform?: NodeJS.Platform;
  /** Test seam: overrides `/usr/bin/sandbox-exec` path for missing-Seatbelt verification. */
  sandboxExecPath?: string;
}

export const LSP_UNTRUSTED_MESSAGE =
  "Language servers are off until this folder is trusted: they run code from the project. In a terminal, run `orvlet trust` in the folder; in the Orvlet app, use Trust this folder and start language servers in the file editor, or Settings → Hooks → Trust folder.";

export interface LspLeaseOptions {
  pluginSources?: readonly LspPluginSource[];
}

/** A server chosen for a file, with its resolved executable. */
export interface ResolvedLspServer {
  spec: LspServerSpec;
  commandPath: string;
}

export interface ResolvedLspTable {
  byExtension: Map<string, ResolvedLspServer>;
  postEditDiagnostics: boolean;
  idleTimeoutMs: number;
  warnings: string[];
}

const livePools = new Set<LspServerPool>();
let exitHookInstalled = false;

export class LspServerPool {
  readonly requestTimeoutMs: number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly locator: ExecutableLocator;
  private readonly sandboxStore: CommandSandboxSettingsStore;
  private readonly slots = new Map<string, ServerSlot>();
  private readonly leases = new Set<LspToolLease>();
  private readonly tableCache = new Map<string, { stamp: string; table: Promise<ResolvedLspTable> }>();
  private sweepTimer: NodeJS.Timeout | undefined;
  private readonly loggedWarnings = new Set<string>();

  constructor(readonly options: LspServerPoolOptions) {
    this.env = options.env ?? process.env;
    this.locator = new ExecutableLocator(this.env, options.searchDirectories);
    this.sandboxStore = new CommandSandboxSettingsStore({
      env: this.env,
      ...(options.commandSandboxSettingsPath ? { settingsPath: options.commandSandboxSettingsPath } : {}),
      ...(options.platform ? { platform: options.platform } : {}),
    });
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    livePools.add(this);
    installExitHook();
  }

  get userConfigPath(): string {
    return this.options.userConfigPath;
  }

  /** One lease per app/session; releasing the last lease stops every server. */
  acquire(options: LspLeaseOptions = {}): LspToolLease {
    const lease = new LspToolLease(this, options.pluginSources ?? [], (released) => this.release(released));
    this.leases.add(lease);
    return lease;
  }

  async resolveTable(
    workspace: LspWorkspaceRef,
    pluginSources: readonly LspPluginSource[],
  ): Promise<ResolvedLspTable> {
    const root = resolve(workspace.workspaceRoot);
    const projectPath = projectLspConfigPath(root);
    const stamp = [
      await configFileStamp(this.options.userConfigPath),
      await configFileStamp(projectPath),
      pluginSources.map((source) => source.manifestPath).join("\n"),
    ].join("|");
    const cacheKey = `${root}\n${pluginFingerprint(pluginSources)}`;
    const cached = this.tableCache.get(cacheKey);
    if (cached && cached.stamp === stamp) return cached.table;
    const table = this.loadTable(projectPath, pluginSources);
    this.tableCache.set(cacheKey, { stamp, table });
    table.catch(() => this.tableCache.delete(cacheKey));
    return table;
  }

  slotFor(workspace: LspWorkspaceRef, server: ResolvedLspServer, idleTimeoutMs: number): ServerSlot {
    const root = resolve(workspace.workspaceRoot);
    const key = [workspaceKeyOf(workspace), root, fingerprint(server)].join("\n");
    let slot = this.slots.get(key);
    if (!slot) {
      const workspaceIdentity = workspace.workspaceIdentity?.trim();
      const resolveSandboxPolicy = async (): Promise<LspSpawnSandboxPolicy> => {
        const scope = {
          workspaceRoot: root,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
        };
        const [state, environmentPolicy] = await Promise.all([
          this.sandboxStore.resolve(scope),
          this.sandboxStore.resolveEnvironmentPolicy(scope),
        ]);
        return {
          privateStateGuard: state.privateStateGuard !== false,
          ...(state.policy.denyRead?.length ? { denyRead: state.policy.denyRead } : {}),
          environmentPolicy,
        };
      };
      slot = new ServerSlot({
        spec: server.spec,
        workspaceKey: workspaceKeyOf(workspace),
        rootPath: root,
        commandPath: server.commandPath,
        env: this.env,
        idleTimeoutMs,
        backoffBaseMs: this.options.backoffBaseMs ?? 500,
        resolveSandboxPolicy,
        ...(this.options.logger ? { logger: this.options.logger } : {}),
        ...(this.options.spawnProcess ? { spawnProcess: this.options.spawnProcess } : {}),
        ...(this.options.platform ? { platform: this.options.platform } : {}),
        ...(this.options.sandboxExecPath ? { sandboxExecPath: this.options.sandboxExecPath } : {}),
      });
      this.slots.set(key, slot);
      this.ensureSweep();
    }
    return slot;
  }

  /** Whether servers may run for this workspace; when not, its running servers are stopped. */
  async checkTrust(workspace: LspWorkspaceRef): Promise<boolean> {
    if (!this.options.isWorkspaceTrusted) return true;
    const trusted = await this.options.isWorkspaceTrusted(workspace).catch(() => false);
    if (!trusted) await this.stopWorkspace(workspace);
    return trusted;
  }

  /** Called when the folder trust file changed: stops servers of folders no longer trusted. */
  async recheckTrust(): Promise<void> {
    const seen = new Map<string, LspWorkspaceRef>();
    for (const slot of this.slots.values()) {
      const workspace = { workspaceRoot: slot.options.rootPath, workspaceIdentity: slot.options.workspaceKey };
      seen.set(`${slot.options.workspaceKey}\n${slot.options.rootPath}`, workspace);
    }
    await Promise.all([...seen.values()].map((workspace) => this.checkTrust(workspace)));
  }

  private async stopWorkspace(workspace: LspWorkspaceRef): Promise<void> {
    const key = workspaceKeyOf(workspace);
    const root = resolve(workspace.workspaceRoot);
    const doomed = [...this.slots.entries()].filter(([, slot]) => slot.options.workspaceKey === key && slot.options.rootPath === root);
    for (const [slotKey] of doomed) this.slots.delete(slotKey);
    await Promise.allSettled(doomed.map(([, slot]) => slot.stop()));
  }

  /** Slots of this workspace whose server is running now. */
  runningSlots(workspace: LspWorkspaceRef): ServerSlot[] {
    const key = workspaceKeyOf(workspace);
    const root = resolve(workspace.workspaceRoot);
    return [...this.slots.values()].filter(
      (slot) =>
        slot.options.workspaceKey === key &&
        slot.options.rootPath === root &&
        slot.runningClient !== undefined,
    );
  }

  async closeAll(): Promise<void> {
    const slots = [...this.slots.values()];
    this.slots.clear();
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
    await Promise.allSettled(slots.map((slot) => slot.stop()));
  }

  killAllNow(): void {
    for (const slot of this.slots.values()) slot.killNow();
  }

  private async release(lease: LspToolLease): Promise<void> {
    this.leases.delete(lease);
    if (this.leases.size === 0) await this.closeAll();
  }

  private async loadTable(
    projectPath: string,
    pluginSources: readonly LspPluginSource[],
  ): Promise<ResolvedLspTable> {
    const detected = new Map<string, string>();
    for (const server of BUILTIN_LSP_SERVERS) {
      for (const binary of server.binaries) {
        const found = await this.locator.find(binary);
        if (found) {
          detected.set(server.name, found);
          break;
        }
      }
    }
    const warnings: string[] = [];
    const layers: LspConfigLayer[] = [builtinLayer(detected)];
    for (const source of pluginSources) {
      const read = await readPluginLspLayer(source);
      warnings.push(...read.warnings);
      if (read.layer) layers.push(read.layer);
    }
    for (const [path, source] of [
      [this.options.userConfigPath, "user"],
      [projectPath, "project"],
    ] as const) {
      const read = await readLspConfigFile(path, source);
      warnings.push(...read.warnings);
      if (read.layer) layers.push(read.layer);
    }
    const merged = mergeLspLayers(layers);
    warnings.push(...merged.warnings);
    const byExtension = new Map<string, ResolvedLspServer>();
    const commands = new Map<LspServerSpec, string | undefined>();
    for (const [extension, spec] of merged.byExtension) {
      if (!commands.has(spec)) {
        const found = await this.locator.find(spec.command);
        if (!found) warnings.push(`LSP server ${spec.name}: command ${spec.command} was not found`);
        commands.set(spec, found);
      }
      const commandPath = commands.get(spec);
      if (commandPath) byExtension.set(extension, { spec, commandPath });
    }
    this.logWarnings(warnings);
    return {
      byExtension,
      postEditDiagnostics: merged.postEditDiagnostics,
      idleTimeoutMs: merged.idleTimeoutMs ?? this.options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
      warnings,
    };
  }

  private logWarnings(warnings: readonly string[]): void {
    for (const warning of warnings) {
      if (this.loggedWarnings.has(warning)) continue;
      this.loggedWarnings.add(warning);
      this.options.logger?.warn("LSP configuration warning", {
        event: "lsp.config.warning",
        module: "adapters.lsp",
        warning,
      });
    }
  }

  private ensureSweep(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      const now = Date.now();
      for (const slot of this.slots.values()) {
        if (slot.isIdle(now)) void slot.stop();
      }
    }, IDLE_SWEEP_MS);
    this.sweepTimer.unref?.();
  }
}

export function workspaceKeyOf(workspace: LspWorkspaceRef): string {
  return workspace.workspaceIdentity?.trim() || resolve(workspace.workspaceRoot);
}

function fingerprint(server: ResolvedLspServer): string {
  const { spec } = server;
  return createHash("sha1")
    .update(
      JSON.stringify([
        spec.name,
        server.commandPath,
        spec.args,
        spec.env,
        spec.initializationOptions ?? null,
        spec.settings ?? null,
        spec.extensionToLanguage,
      ]),
    )
    .digest("hex");
}

function pluginFingerprint(sources: readonly LspPluginSource[]): string {
  return sources.map((source) => `${source.name}=${source.rootPath}`).join(";");
}

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const pool of livePools) pool.killAllNow();
  });
}

/** Stops a pool's servers and forgets it (tests and app shutdown). */
export async function disposeLspServerPool(pool: LspServerPool): Promise<void> {
  livePools.delete(pool);
  await pool.closeAll();
}
