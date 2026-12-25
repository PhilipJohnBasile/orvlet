// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import type { ServerWorkflowEngine } from "@orvlet/services/server-workflows";
import { createServiceLogger } from "@orvlet/services/logger/serviceLogger";

const logger = createServiceLogger("server-workflow-trigger-host");
type WorkflowOwner = Pick<ServerWorkflowEngine, "workspace" | "tick" | "dispatch" | "workbenchSnapshot">;

export interface ServerWorkflowTriggerHostOptions {
  workspacePath: string;
  workspaceIdentity?: string;
  tickIntervalMs?: number;
  enabled?: () => Promise<boolean>;
}

/** The workspace engine owns admission and durable state; this adapter owns only its clock loop. */
export class ServerWorkflowTriggerHost {
  private timer?: ReturnType<typeof setTimeout>;
  private inFlight?: Promise<void>;
  private started = false;
  private disposed = false;
  private readonly interval: number;
  private readonly enabled?: () => Promise<boolean>;

  constructor(private readonly engine: WorkflowOwner, options: ServerWorkflowTriggerHostOptions) {
    if (engine.workspace !== (options.workspaceIdentity?.trim() || options.workspacePath)) {
      throw Error("Workflow trigger host workspace mismatch");
    }
    this.enabled = options.enabled;
    this.interval = options.tickIntervalMs ?? 1_000;
    if (!Number.isInteger(this.interval) || this.interval < 10 || this.interval > 60_000) {
      throw Error("Workflow trigger tick interval must be between 10 and 60000 milliseconds");
    }
  }

  start(): void {
    if (this.disposed) throw Error("Workflow trigger host is disposed");
    if (this.started) return;
    this.started = true;
    this.runScheduledTick();
  }

  tickNow(): Promise<void> {
    if (this.disposed) return Promise.reject(Error("Workflow trigger host is disposed"));
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.advance().finally(() => { this.inFlight = undefined; });
    return this.inFlight;
  }

  private async advance(): Promise<void> {
    if (this.enabled && (!await this.enabled() || this.disposed)) return;
    await this.engine.tick();
    if (this.disposed) return;
    const snapshot = await this.engine.workbenchSnapshot();
    if (this.disposed) return;
    if (snapshot.workspaceKey !== this.engine.workspace) throw Error("Workflow projection workspace mismatch");
    const latest = new Map<string, (typeof snapshot.definitions)[number]>();
    for (const definition of snapshot.definitions) {
      if (definition.workspaceKey !== this.engine.workspace) continue;
      const prior = latest.get(definition.id);
      if (!prior || prior.version < definition.version) latest.set(definition.id, definition);
    }
    for (const definition of latest.values()) {
      for (const trigger of definition.triggers) {
        if (this.disposed) return;
        if (trigger.kind === "interval" || trigger.kind === "daily") {
          await this.engine.dispatch(definition.id, trigger.kind);
        }
      }
    }
  }

  private runScheduledTick(): void {
    void this.tickNow().catch(() => {
      logger.error("Workflow trigger tick failed");
    }).finally(() => {
      if (this.disposed) return;
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.runScheduledTick();
      }, this.interval);
      this.timer.unref();
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    await this.inFlight;
  }
}
