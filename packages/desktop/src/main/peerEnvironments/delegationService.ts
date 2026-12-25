// Cross-machine task delegation over a peer link (specs/peer-environments.md, "Links"): a durable
// journal of delegated tasks. A delegation starts an ordinary thread on the linked environment, follows
// it to its end, and records the result for the parent thread. The journal is a file, so a delegation
// survives an app restart; a revoked, expired or removed link fails the task with that reason.
// Main owns the transport and the journal, not task state: the remote thread lives on the other machine.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { delegationRecordSchema, type DelegationRecord } from "@orvlet/shared/peer-environments";
import type { PinnedResponse } from "./peerRoutes.js";

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

const fileSchema = z.object({ version: z.literal(1), delegations: z.array(delegationRecordSchema).max(500) }).strict();

export interface DelegationPeers {
  /** The saved environment's link, or null when it is not linked. */
  linkOf(environmentId: string): { state: "active" | "expired" | "revoked" } | null;
  linksEnabled(): boolean;
  call(environmentId: string, input: { method: "GET" | "POST"; path: string; body?: unknown }): Promise<PinnedResponse>;
}

export interface DelegationDeps {
  path: string;
  peers: DelegationPeers;
  now: () => number;
  logger: Logger;
  newId?: () => string;
  /** How long to wait between looks at a running remote thread. */
  pollMs?: number;
  onChanged?: (records: DelegationRecord[]) => void;
}

export interface DelegateInput {
  parentTaskId: string;
  environmentId: string;
  /** The project's id as the other machine lists it, when the agent names one. */
  projectId?: string;
  /** Otherwise: the name of the local project, which must match one project the other machine allows. */
  projectName?: string;
  prompt: string;
}

const TERMINAL = new Set(["done", "failed"]);

export class DelegationService {
  private records: DelegationRecord[] = [];
  private readonly environmentOf = new Map<string, string>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private stopped = false;
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly deps: DelegationDeps) {}

  /** Loads the journal and resumes every delegation that had not finished. */
  async initialize(): Promise<void> {
    try {
      const parsed = fileSchema.parse(JSON.parse(await readFile(this.deps.path, "utf8")));
      this.records = parsed.delegations;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.logger.warn("[delegation] the journal could not be read");
    }
    for (const record of this.records) {
      const environmentId = record.linkId;
      this.environmentOf.set(record.id, environmentId);
      if (!TERMINAL.has(record.state)) this.schedule(record.id, 0);
    }
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  list(): DelegationRecord[] {
    return this.records.map((record) => ({ ...record }));
  }

  /** Records a delegation and starts it. Returns at once; follow it with `list()`. */
  async delegate(input: DelegateInput): Promise<DelegationRecord> {
    const now = this.deps.now();
    const record: DelegationRecord = {
      id: (this.deps.newId ?? randomUUID)(),
      parentTaskId: input.parentTaskId,
      linkId: input.environmentId,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.projectName ? { projectName: input.projectName } : {}),
      prompt: input.prompt,
      state: "queued",
      createdAt: now,
      updatedAt: now,
      delivered: false,
    };
    this.environmentOf.set(record.id, input.environmentId);
    this.records.push(record);
    await this.persist();
    this.schedule(record.id, 0);
    return { ...record };
  }

  /** A consumer (the parent thread's wake-up) confirms it received the outcome. */
  async markDelivered(id: string): Promise<void> {
    const record = this.records.find((candidate) => candidate.id === id);
    if (!record || record.delivered) return;
    this.update(record, { delivered: true });
    await this.persist();
  }

  /** Finished delegations whose parent has not been told yet. */
  undelivered(): DelegationRecord[] {
    return this.records.filter((record) => TERMINAL.has(record.state) && !record.delivered).map((record) => ({ ...record }));
  }

  private update(record: DelegationRecord, patch: Partial<DelegationRecord>): void {
    Object.assign(record, patch, { updatedAt: this.deps.now() });
  }

  private schedule(id: string, delayMs: number): void {
    if (this.stopped) return;
    const existing = this.timers.get(id);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.timers.delete(id);
      void this.advance(id).catch((error: unknown) => this.deps.logger.warn("[delegation] step failed", error));
    }, delayMs);
    timer.unref?.();
    this.timers.set(id, timer);
  }

  private async fail(record: DelegationRecord, reason: string): Promise<void> {
    this.update(record, { state: "failed", failure: reason.slice(0, 500) });
    this.deps.logger.info(`[delegation] ${record.id} failed`);
    await this.persist();
  }

  private async advance(id: string): Promise<void> {
    const record = this.records.find((candidate) => candidate.id === id);
    if (!record || TERMINAL.has(record.state)) return;
    const environmentId = this.environmentOf.get(id) ?? record.linkId;
    const link = this.deps.peers.linkOf(environmentId);
    if (!link) return this.fail(record, "The environment was removed, so the delegation cannot continue.");
    if (link.state === "revoked") return this.fail(record, "The link was revoked.");
    if (link.state === "expired") return this.fail(record, "The link expired after 30 days.");
    if (!this.deps.peers.linksEnabled()) return this.fail(record, "Environment links are off in Labs on this machine.");

    if (record.state === "queued") {
      const projectId = await this.resolveProject(record, environmentId);
      if (typeof projectId !== "string") return this.fail(record, projectId.reason);
      const started = await this.deps.peers.call(environmentId, { method: "POST", path: "/api/v1/tasks", body: { projectId, prompt: record.prompt } });
      if (!started.ok) {
        // The other machine is not reachable right now: the start is not known to have happened, so ask again later.
        if (started.error === "The link was revoked." || started.error === "The link expired after 30 days.") return this.fail(record, started.error);
        this.schedule(id, this.deps.pollMs ?? 5000);
        return;
      }
      const body = started.body as { outcome?: string; taskId?: string; message?: string; error?: string } | null;
      if (started.status === 401) return this.fail(record, "The link was revoked.");
      if (started.status !== 200 || body?.outcome !== "done" || !body.taskId) {
        return this.fail(record, body?.message ?? body?.error ?? "The other machine did not start the task.");
      }
      this.update(record, { state: "running", remoteTaskId: body.taskId, projectId });
      await this.persist();
    }
    await this.follow(record, environmentId);
  }

  private async resolveProject(record: DelegationRecord, environmentId: string): Promise<string | { reason: string }> {
    const options = await this.deps.peers.call(environmentId, { method: "GET", path: "/api/v1/start-options" });
    if (!options.ok) return { reason: options.error };
    if (options.status === 401) return { reason: "The link was revoked." };
    const projects = ((options.body as { projects?: Array<{ id: string; name: string }> } | null)?.projects ?? []);
    if (record.projectId) {
      return projects.some((project) => project.id === record.projectId)
        ? record.projectId
        : { reason: "The other machine does not allow new tasks in that project, or it is not open there." };
    }
    const name = record.projectName?.trim().toLowerCase();
    const matches = name ? projects.filter((project) => project.name.trim().toLowerCase() === name) : [];
    if (matches.length === 1) return matches[0]!.id;
    return {
      reason:
        matches.length > 1
          ? "More than one project on the other machine has this name. Name the project by id."
          : "The other machine has no open, allowed project with the same repository. Name a project by id.",
    };
  }

  private async follow(record: DelegationRecord, environmentId: string): Promise<void> {
    if (!record.remoteTaskId) return this.fail(record, "The remote task was not recorded.");
    const detail = await this.deps.peers.call(environmentId, { method: "GET", path: `/api/v1/tasks/${encodeURIComponent(record.remoteTaskId)}` });
    if (!detail.ok) {
      if (detail.error === "The link was revoked." || detail.error === "The link expired after 30 days.") return this.fail(record, detail.error);
      this.schedule(record.id, this.deps.pollMs ?? 5000);
      return;
    }
    if (detail.status === 401) return this.fail(record, "The link was revoked.");
    const wrapper = detail.body as { state?: string; detail?: { status?: string; items?: Array<{ kind: string; text?: string }> } } | null;
    const body = wrapper?.state === "ready" ? wrapper.detail : undefined;
    if (detail.status === 404 || !body?.status) {
      this.schedule(record.id, this.deps.pollMs ?? 5000);
      return;
    }
    if (body.status === "done" || body.status === "failed" || body.status === "stopped") {
      const lastAssistant = [...(body.items ?? [])].reverse().find((item) => item.kind === "assistant" && item.text);
      if (body.status === "done") this.update(record, { state: "done", result: (lastAssistant?.text ?? "The task finished without a message.").slice(0, 20_000) });
      else this.update(record, { state: "failed", failure: `The delegated task ${body.status === "stopped" ? "was stopped" : "failed"} on the other machine.` });
      await this.persist();
      return;
    }
    this.schedule(record.id, this.deps.pollMs ?? 5000);
  }

  private persist(): Promise<void> {
    const snapshot = this.records.map((record) => ({ ...record }));
    const next = this.writing.then(async () => {
      await mkdir(dirname(this.deps.path), { recursive: true });
      const temp = `${this.deps.path}.${process.pid}.tmp`;
      await writeFile(temp, JSON.stringify({ version: 1, delegations: snapshot }, null, 2), { mode: 0o600 });
      try {
        await rename(temp, this.deps.path);
      } catch (error) {
        await rm(temp, { force: true });
        throw error;
      }
      this.deps.onChanged?.(snapshot);
    });
    this.writing = next.catch(() => undefined);
    return next;
  }
}
