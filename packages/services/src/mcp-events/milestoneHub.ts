import { createHash, randomUUID } from "node:crypto";
import { resolveWorkspaceKey } from "@orvlet/shared/workspace-key";
import { mcpWorkspaceProjectId } from "./projectMilestones.js";
import {
  milestoneNameSchema,
  milestonePayloads,
  type MilestoneFilter,
  type MilestoneName,
  type MilestoneOccurrence,
  type MilestonePage,
  type MilestonePoll,
  type MilestoneRead,
  type MilestoneSource,
} from "@orvlet/shared/mcp-events-publisher";

interface Entry {
  workspace: string;
  occurrence: MilestoneOccurrence;
}

function matches(entry: Entry, workspaces: ReadonlySet<string>, read: MilestoneRead): boolean {
  if ((workspaces.size > 0 && !workspaces.has(entry.workspace)) || entry.occurrence.name !== read.name) return false;
  const data = entry.occurrence.data;
  const filter: MilestoneFilter = read.arguments ?? {};
  return (
    (!filter.workspaceKey || filter.workspaceKey === entry.workspace) &&
    (!data.child || filter.includeChildren === true) &&
    (!filter.projectIds || filter.projectIds.includes(data.projectId) ||
      (filter.projectIds.includes(entry.workspace) && data.projectId === mcpWorkspaceProjectId(entry.workspace))) &&
    (!filter.taskIds || ("taskId" in data && filter.taskIds.includes(data.taskId))) &&
    (!filter.workflows || ("workflowName" in data && data.workflowName !== undefined && filter.workflows.includes(data.workflowName))) &&
    (!filter.workflowRunIds || ("workflowRunId" in data && data.workflowRunId !== undefined && filter.workflowRunIds.includes(data.workflowRunId))) &&
    (!filter.runIds || ("runId" in data && filter.runIds.includes(data.runId)))
  );
}

/** One per Local Host. Followers drain the ring on demand and never accumulate their own queue. */
export class MilestoneHub implements MilestoneSource {
  private readonly epoch = randomUUID();
  private readonly ring: (Entry | undefined)[];
  private readonly seen = new Set<string>();
  private readonly waiters = new Set<() => void>();
  private readonly lifetime = new AbortController();
  private position = 0;

  constructor(private readonly capacity = 1000, private readonly now = Date.now) {
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 1000) throw new RangeError("Invalid milestone ring capacity.");
    this.ring = Array.from({ length: capacity });
  }

  publish(workspace: { workspaceIdentity?: string; workspacePath: string }, name: MilestoneName, payload: unknown): boolean {
    if (this.lifetime.signal.aborted) return false;
    const workspaceKey = resolveWorkspaceKey(workspace);
    const named = milestoneNameSchema.safeParse(name);
    if (!named.success || !workspaceKey || workspaceKey.length > 4096) return false;
    const parsed = milestonePayloads[named.data].safeParse(payload);
    if (!parsed.success) return false;
    const data = Object.freeze(parsed.data);
    const eventId = `evt_${createHash("sha256").update(JSON.stringify([workspaceKey, name, data.id])).digest("base64url")}`;
    if (this.seen.has(eventId)) return false;
    const index = this.position % this.capacity;
    const old = this.ring[index];
    if (old) this.seen.delete(old.occurrence.eventId);
    this.seen.add(eventId);
    const cursor = this.cursor(++this.position);
    this.ring[index] = {
      workspace: workspaceKey,
      occurrence: Object.freeze({ eventId, name, cursor, timestamp: data.occurredAt, data }),
    };
    for (const notify of this.waiters) notify();
    return true;
  }

  close(): void {
    this.lifetime.abort();
  }

  async poll(read: MilestonePoll, workspaces: readonly string[], signal: AbortSignal): Promise<MilestonePage> {
    this.lifetime.signal.throwIfAborted();
    signal.throwIfAborted();
    return this.read(read, new Set(workspaces), read.maxEvents ?? 100);
  }

  async *follow(read: MilestoneRead, workspaces: readonly string[], signal: AbortSignal): AsyncIterable<MilestonePage> {
    const scope = new Set(workspaces);
    const active = AbortSignal.any([signal, this.lifetime.signal]);
    let cursor = read.cursor;
    while (!active.aborted) {
      // Reading and capturing the head happen in the same turn. Any later publication
      // is either already visible at the next iteration or will wake the waiter.
      const page = this.read({ ...read, cursor }, scope, 100);
      const head = this.position;
      yield page;
      cursor = page.cursor;
      if (!page.hasMore && head === this.position && !active.aborted) await this.wait(active);
    }
  }

  private cursor(position: number): string {
    return `${this.epoch}.${position}`;
  }

  private read(read: MilestoneRead, workspaces: ReadonlySet<string>, limit: number): MilestonePage {
    const floor = Math.max(0, this.position - this.capacity);
    const raw = read.cursor?.match(/^([\w-]+)\.(0|[1-9]\d*)$/u);
    const parsed = raw?.[1] === this.epoch ? Number(raw[2]) : NaN;
    const valid = Number.isSafeInteger(parsed) && parsed >= floor && parsed <= this.position;
    const start = read.cursor === null ? this.position : valid ? parsed : floor;
    const cutoff = read.maxAgeMs === undefined ? -Infinity : this.now() - read.maxAgeMs;
    let truncated = read.cursor !== null && !valid;
    let startCursor = this.cursor(this.position);
    let position = start;
    const events: MilestoneOccurrence[] = [];
    for (let next = start + 1; next <= this.position; next++) {
      const entry = this.ring[(next - 1) % this.capacity];
      if (entry && matches(entry, workspaces, read)) {
        if (Date.parse(entry.occurrence.timestamp) < cutoff) {
          truncated = true;
        } else {
          if (events.length === limit) break;
          if (events.length === 0) startCursor = this.cursor(next - 1);
          events.push(entry.occurrence);
        }
      }
      position = next;
    }
    return { startCursor, cursor: this.cursor(position), events, truncated, hasMore: position < this.position };
  }

  private wait(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const notify = () => {
        this.waiters.delete(notify);
        signal.removeEventListener("abort", notify);
        resolve();
      };
      this.waiters.add(notify);
      signal.addEventListener("abort", notify, { once: true });
    });
  }
}
