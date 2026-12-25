/**
 * The window's single owner of MCP App instances (specs/mcp-apps.md, "Stateful interactions and
 * negotiated capabilities", row 1538): which mount of an instance is current, its staged model
 * context for the user's next message in that task, and its UI-private instance state. In memory
 * only; nothing here is sent anywhere. The bridge writes through a mount id (stale mounts are
 * refused); the composer reads one task's contexts and includes, removes or consumes them.
 * Revocation (server disabled, removed or disconnected; task deleted) drops all of it at once.
 */
import { useSyncExternalStore } from "react";
import {
  mcpAppModelContextLabel,
  renderMcpAppModelContext,
  MCP_APP_MODEL_CONTEXT_LIMITS,
  type McpAppModelContextUpdate,
} from "./mcpAppHostCapabilities.js";

export interface McpAppInstanceIdentity {
  /** `workspaceIdentity?.trim() || workspacePath`. */
  workspaceKey: string;
  remoteSessionId: string | null;
  /** The task the app was opened from; null on the Apps page. */
  taskId: string | null;
  /** The tool call (run) that produced the app; null on the Apps page. */
  toolCallId: string | null;
  serverName: string;
  resourceUri: string;
}

/** The composer scope a staged context belongs to. */
export interface McpAppContextScope {
  workspaceKey: string;
  remoteSessionId: string | null;
  taskId: string;
}

export interface McpAppStagedContext {
  instanceKey: string;
  serverName: string;
  resourceUri: string;
  /** Increases with every staged update in this window. */
  sequence: number;
  update: McpAppModelContextUpdate;
  /** The model-visible item exactly as it would be sent. */
  item: { path: string; text: string };
  /**
   * The user chose Include for this staged context. It holds for newer updates while the context
   * stays staged; ×, clearing, eviction, consumption, closing and revocation reset it.
   */
  included: boolean;
}

/** Which instances a revocation covers: one workspace, narrowed by server and/or task. */
export interface McpAppRevocationMatch {
  workspaceKey: string;
  serverName?: string;
  taskId?: string;
}

export type McpAppStageResult = "staged" | "cleared" | "stale" | "too-large" | "no-task";

export const MCP_APP_MAX_STAGED_CONTEXTS_PER_TASK = 4;
export const MCP_APP_MAX_INSTANCE_STATES = 32;
/** Revoked mounts whose reason the pane can still show (oldest forgotten first). */
const MAX_REVOKED_MOUNTS = 64;

interface MountRecord {
  instanceKey: string;
  identity: McpAppInstanceIdentity;
  revision: string;
}

interface StateRecord {
  revision: string;
  json: string;
  identity: McpAppInstanceIdentity;
}

function normalizeRemote(value: string | null | undefined): string | null {
  return value && value.trim() ? value : null;
}

export function mcpAppInstanceKey(identity: McpAppInstanceIdentity): string {
  return JSON.stringify([
    identity.workspaceKey,
    normalizeRemote(identity.remoteSessionId),
    identity.taskId,
    identity.toolCallId,
    identity.serverName,
    identity.resourceUri,
  ]);
}

/** The parts of an instance key (built by `mcpAppInstanceKey`) that revocation matches on. */
function identityOfInstanceKey(
  instanceKey: string,
): Pick<McpAppInstanceIdentity, "workspaceKey" | "taskId" | "serverName"> | null {
  try {
    const parts: unknown = JSON.parse(instanceKey);
    if (!Array.isArray(parts) || parts.length !== 6) return null;
    const [workspaceKey, , taskId, , serverName] = parts as unknown[];
    if (typeof workspaceKey !== "string" || typeof serverName !== "string") return null;
    return { workspaceKey, taskId: typeof taskId === "string" ? taskId : null, serverName };
  } catch {
    return null;
  }
}

export function mcpAppContextScopeKey(scope: McpAppContextScope): string {
  return JSON.stringify([scope.workspaceKey, normalizeRemote(scope.remoteSessionId), scope.taskId]);
}

function scopeOf(identity: McpAppInstanceIdentity): McpAppContextScope | null {
  if (!identity.taskId) return null;
  return {
    workspaceKey: identity.workspaceKey,
    remoteSessionId: normalizeRemote(identity.remoteSessionId),
    taskId: identity.taskId,
  };
}

const EMPTY: readonly McpAppStagedContext[] = Object.freeze([]);

export class McpAppInstanceStore {
  private readonly mounts = new Map<string, MountRecord>();
  private readonly currentMount = new Map<string, string>();
  /** Insertion order is recency (least recent first). */
  private readonly states = new Map<string, StateRecord>();
  private readonly contexts = new Map<string, readonly McpAppStagedContext[]>();
  private readonly includedInstances = new Set<string>();
  /** Insertion order is age (oldest first). */
  private readonly revokedMounts = new Map<string, string>();
  private readonly listeners = new Set<() => void>();
  private sequence = 0;
  private mountCounter = 0;

  constructor(private readonly createMountId: () => string = () => `mount-${Date.now()}-${Math.random().toString(36).slice(2)}`) {}

  /**
   * A new mount becomes the instance's only current mount. The previous mount turns stale and its
   * staged context is dropped; state saved for another resource revision is discarded.
   */
  attach(identity: McpAppInstanceIdentity, revision: string): string {
    this.mountCounter += 1;
    const mountId = `${this.createMountId()}-${this.mountCounter}`;
    const instanceKey = mcpAppInstanceKey(identity);
    const previous = this.currentMount.get(instanceKey);
    if (previous) this.mounts.delete(previous);
    this.mounts.set(mountId, { instanceKey, identity, revision });
    this.currentMount.set(instanceKey, mountId);
    const state = this.states.get(instanceKey);
    if (state && state.revision !== revision) this.states.delete(instanceKey);
    this.dropContext(identity, instanceKey);
    this.includedInstances.delete(instanceKey);
    this.emit();
    return mountId;
  }

  /** The app closed (teardown): its mount turns stale and its unsent context is dropped. */
  detach(mountId: string): void {
    const mount = this.mounts.get(mountId);
    if (!mount) return;
    this.mounts.delete(mountId);
    if (this.currentMount.get(mount.instanceKey) === mountId) {
      this.currentMount.delete(mount.instanceKey);
      this.includedInstances.delete(mount.instanceKey);
      this.dropContext(mount.identity, mount.instanceKey);
    }
    this.emit();
  }

  isCurrent(mountId: string): boolean {
    const mount = this.mounts.get(mountId);
    return Boolean(mount && this.currentMount.get(mount.instanceKey) === mountId);
  }

  /** Replaces (or, with null, clears) the instance's staged context. */
  stageContext(mountId: string, update: McpAppModelContextUpdate | null): McpAppStageResult {
    const mount = this.mounts.get(mountId);
    if (!mount || !this.isCurrent(mountId)) return "stale";
    const scope = scopeOf(mount.identity);
    if (!scope) return "no-task";
    if (update === null) {
      // Cleared by the app: what it sends next is new content the user has not reviewed.
      this.dropContext(mount.identity, mount.instanceKey);
      this.includedInstances.delete(mount.instanceKey);
      this.emit();
      return "cleared";
    }
    const text = renderMcpAppModelContext({
      serverName: mount.identity.serverName,
      resourceUri: mount.identity.resourceUri,
      update,
    });
    if (text.length > MCP_APP_MODEL_CONTEXT_LIMITS.maxRenderedCharacters) return "too-large";
    this.sequence += 1;
    const entry: McpAppStagedContext = {
      instanceKey: mount.instanceKey,
      serverName: mount.identity.serverName,
      resourceUri: mount.identity.resourceUri,
      sequence: this.sequence,
      update,
      item: { path: mcpAppModelContextLabel(mount.identity.serverName), text },
      included: this.includedInstances.has(mount.instanceKey),
    };
    const key = mcpAppContextScopeKey(scope);
    const others = (this.contexts.get(key) ?? EMPTY).filter((item) => item.instanceKey !== mount.instanceKey);
    const next = [...others, entry];
    while (next.length > MCP_APP_MAX_STAGED_CONTEXTS_PER_TASK) {
      const evicted = next.shift();
      if (evicted) this.includedInstances.delete(evicted.instanceKey);
    }
    this.contexts.set(key, next);
    this.emit();
    return "staged";
  }

  /** UI-private state of the mount's instance; `undefined` when the mount is stale. */
  readState(mountId: string): string | null | undefined {
    const mount = this.mounts.get(mountId);
    if (!mount || !this.isCurrent(mountId)) return undefined;
    const state = this.states.get(mount.instanceKey);
    if (!state || state.revision !== mount.revision) return null;
    // Reading counts as use for the window's bound.
    this.states.delete(mount.instanceKey);
    this.states.set(mount.instanceKey, state);
    return state.json;
  }

  /** Saves (or, with null, clears) the instance's state; false when the mount is stale. */
  writeState(mountId: string, json: string | null): boolean {
    const mount = this.mounts.get(mountId);
    if (!mount || !this.isCurrent(mountId)) return false;
    this.states.delete(mount.instanceKey);
    if (json !== null) {
      this.states.set(mount.instanceKey, { revision: mount.revision, json, identity: mount.identity });
      while (this.states.size > MCP_APP_MAX_INSTANCE_STATES) {
        const oldest = this.states.keys().next().value;
        if (oldest === undefined) break;
        this.states.delete(oldest);
      }
    }
    return true;
  }

  contextsFor(scope: McpAppContextScope): readonly McpAppStagedContext[] {
    return this.contexts.get(mcpAppContextScopeKey(scope)) ?? EMPTY;
  }

  setIncluded(scope: McpAppContextScope, instanceKey: string, included: boolean): void {
    const key = mcpAppContextScopeKey(scope);
    const current = this.contexts.get(key);
    if (!current?.some((item) => item.instanceKey === instanceKey)) return;
    if (included) this.includedInstances.add(instanceKey);
    else this.includedInstances.delete(instanceKey);
    this.contexts.set(
      key,
      current.map((item) => (item.instanceKey === instanceKey ? { ...item, included } : item)),
    );
    this.emit();
  }

  /**
   * Removes a staged context until the app sends a newer one. The Include choice goes with it: the
   * newer context is not included until the user chooses Include again.
   */
  remove(scope: McpAppContextScope, instanceKey: string): void {
    const key = mcpAppContextScopeKey(scope);
    const current = this.contexts.get(key);
    if (!current?.some((item) => item.instanceKey === instanceKey)) return;
    this.setScope(key, current.filter((item) => item.instanceKey !== instanceKey));
    this.includedInstances.delete(instanceKey);
    this.emit();
  }

  /** After a message carried these contexts: each is removed unless a newer one replaced it. */
  consume(scope: McpAppContextScope, sent: ReadonlyArray<{ instanceKey: string; sequence: number }>): void {
    if (sent.length === 0) return;
    const key = mcpAppContextScopeKey(scope);
    const current = this.contexts.get(key);
    if (!current) return;
    const next = current.filter(
      (item) => !sent.some((done) => done.instanceKey === item.instanceKey && done.sequence === item.sequence),
    );
    if (next.length === current.length) return;
    // A context that was sent is gone; the app's next one needs Include again. A newer context that
    // replaced it during the send keeps the choice (it is still staged).
    for (const item of current) {
      if (!next.includes(item)) this.includedInstances.delete(item.instanceKey);
    }
    this.setScope(key, next);
    this.emit();
  }

  /**
   * Revokes every instance of a workspace that matches (a server was disabled, removed or
   * disconnected, or a task was deleted): its mounts turn stale with a reason the pane shows, and
   * its staged context, Include choice and instance state are dropped. Returns how many instances
   * were affected. Another workspace key (another remote identity on the same path) is untouched.
   */
  revoke(match: McpAppRevocationMatch, reason: string): number {
    const matches = (identity: Pick<McpAppInstanceIdentity, "workspaceKey" | "taskId" | "serverName">) =>
      identity.workspaceKey === match.workspaceKey &&
      (match.serverName === undefined || identity.serverName === match.serverName) &&
      (match.taskId === undefined || identity.taskId === match.taskId);
    const affected = new Set<string>();
    for (const [mountId, mount] of [...this.mounts]) {
      if (!matches(mount.identity)) continue;
      affected.add(mount.instanceKey);
      this.mounts.delete(mountId);
      this.revokedMounts.delete(mountId);
      this.revokedMounts.set(mountId, reason);
      if (this.currentMount.get(mount.instanceKey) === mountId) this.currentMount.delete(mount.instanceKey);
    }
    while (this.revokedMounts.size > MAX_REVOKED_MOUNTS) {
      const oldest = this.revokedMounts.keys().next().value;
      if (oldest === undefined) break;
      this.revokedMounts.delete(oldest);
    }
    for (const [instanceKey, state] of [...this.states]) {
      if (!matches(state.identity)) continue;
      affected.add(instanceKey);
      this.states.delete(instanceKey);
    }
    for (const [key, items] of [...this.contexts]) {
      const kept: McpAppStagedContext[] = [];
      for (const item of items) {
        const identity = identityOfInstanceKey(item.instanceKey);
        if (identity && matches(identity)) affected.add(item.instanceKey);
        else kept.push(item);
      }
      if (kept.length !== items.length) this.setScope(key, kept);
    }
    for (const instanceKey of affected) this.includedInstances.delete(instanceKey);
    if (affected.size > 0) this.emit();
    return affected.size;
  }

  /** Why a mount was revoked (shown in its pane); null when it was not revoked. */
  revocationReason(mountId: string): string | null {
    return this.revokedMounts.get(mountId) ?? null;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private setScope(key: string, items: readonly McpAppStagedContext[]): void {
    if (items.length > 0) this.contexts.set(key, items);
    else this.contexts.delete(key);
  }

  private dropContext(identity: McpAppInstanceIdentity, instanceKey: string): void {
    const scope = scopeOf(identity);
    if (!scope) return;
    const key = mcpAppContextScopeKey(scope);
    const current = this.contexts.get(key);
    if (!current?.some((item) => item.instanceKey === instanceKey)) return;
    this.setScope(key, current.filter((item) => item.instanceKey !== instanceKey));
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}

/** The window's store (renderer memory; a reload starts empty). */
export const mcpAppInstanceStore = new McpAppInstanceStore(() =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `mount-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

/** One task's staged contexts (empty for a draft without a task). */
export function useMcpAppStagedContexts(
  scope: McpAppContextScope | null,
  store: McpAppInstanceStore = mcpAppInstanceStore,
): readonly McpAppStagedContext[] {
  return useSyncExternalStore(
    store.subscribe,
    () => (scope ? store.contextsFor(scope) : EMPTY),
    () => EMPTY,
  );
}
