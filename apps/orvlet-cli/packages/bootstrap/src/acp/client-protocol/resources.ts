// Durable resource attachments on stored tasks (specs/client-protocol-extensions.md, row 1832).
// A task keeps up to 100 references (a pull request, an issue, a page, a file) as session entries of
// its own store. Clients add, remove and list them, and look up the tasks that reference a resource,
// all without loading the agent and without touching the transcript or the resource.
import { resolve } from "node:path";
import { z } from "zod";
import type { SessionId, SessionInfo, SessionStorePort } from "@orvlet/contracts";
import {
  MAX_RESOURCE_ATTACHMENTS,
  SESSION_ENTRY_RESOURCE_ATTACHMENT,
  activeResourceAttachments,
  buildResourceAttachmentEntry,
  resourceReferenceKey,
  resourceReferenceSchema,
  type ResourceAttachmentEntry,
} from "@orvlet/shared/session-resource-attachments";
import { AcpError, AcpErrorCode, parseParams } from "../protocol.js";
import { isLocalRootSessionOf } from "../session-snapshot.js";

const sessionId = z.string().min(1).max(512);
const cwd = z.string().min(1).max(4096).refine((value) => value.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(value), {
  message: "must be an absolute path",
});

export const resourceParamsSchemas = {
  add: z.object({ cwd, sessionId, resource: resourceReferenceSchema }).strict(),
  remove: z.object({ cwd, sessionId, key: z.string().min(1).max(2200) }).strict(),
  list: z.object({ cwd, sessionId }).strict(),
  find: z.object({ cwd, resource: resourceReferenceSchema }).strict(),
};

export type ResourceStore = Pick<SessionStorePort, "getSession" | "listSessions" | "sessionEntries" | "saveSessionEntry">;

export interface SessionResourcesDeps {
  store: ResourceStore;
  notify(method: string, params: unknown): void;
}

const MAX_FIND_SESSIONS = 1000;

/**
 * Changes made through any connection of this process reach every connection (the socket transport
 * serves several clients at once): a client that lists a task's references sees when another client
 * changes them.
 */
const changeListeners = new Set<(event: { sessionId: string; count: number }) => void>();

export class SessionResources {
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly onChange: (event: { sessionId: string; count: number }) => void;

  constructor(private readonly deps: SessionResourcesDeps) {
    this.onChange = (event) => deps.notify("_orvlet/session/resources_changed", event);
    changeListeners.add(this.onChange);
  }

  /** Stops forwarding other connections' changes to this connection. */
  dispose(): void {
    changeListeners.delete(this.onChange);
  }

  private announce(event: { sessionId: string; count: number }): void {
    for (const listener of [...changeListeners]) listener(event);
  }

  async add(rawParams: unknown) {
    const params = parseParams(resourceParamsSchemas.add, rawParams);
    return this.serialized(params.sessionId, async () => {
      const info = await this.requireSession(params.sessionId, params.cwd);
      const save = this.requireSave();
      const entries = await this.entriesOf(info.id);
      const key = resourceReferenceKey(params.resource);
      const active = activeResourceAttachments(entries);
      if (!active.some((item) => item.key === key)) {
        if (active.length >= MAX_RESOURCE_ATTACHMENTS)
          throw new AcpError(
            AcpErrorCode.InvalidParams,
            `A task can carry at most ${MAX_RESOURCE_ATTACHMENTS} resource references.`,
            { reason: "too_many_resources", limit: MAX_RESOURCE_ATTACHMENTS },
          );
        // Strictly after every earlier reference, so the list keeps the order they were added in.
        const latest = entries.reduce((max, entry) => Math.max(max, entry.time.created), 0);
        const now = Math.max(Date.now(), latest + 1);
        await save(buildResourceAttachmentEntry({ sessionId: String(info.id), resource: params.resource, now }) as never);
        this.announce({ sessionId: String(info.id), count: active.length + 1 });
      }
      return { key, resources: await this.listOf(info.id) };
    });
  }

  async remove(rawParams: unknown) {
    const params = parseParams(resourceParamsSchemas.remove, rawParams);
    return this.serialized(params.sessionId, async () => {
      const info = await this.requireSession(params.sessionId, params.cwd);
      const save = this.requireSave();
      const entries = await this.entriesOf(info.id);
      const found = activeResourceAttachments(entries).find((item) => item.key === params.key);
      if (!found)
        throw new AcpError(AcpErrorCode.InvalidParams, "The task has no such resource reference.", { reason: "unknown_resource" });
      await save(
        buildResourceAttachmentEntry({ sessionId: String(info.id), resource: found.resource, removed: true, created: found.addedAt }) as never,
      );
      const resources = await this.listOf(info.id);
      this.announce({ sessionId: String(info.id), count: resources.length });
      return { resources };
    });
  }

  async list(rawParams: unknown) {
    const params = parseParams(resourceParamsSchemas.list, rawParams);
    const info = await this.requireSession(params.sessionId, params.cwd);
    return { resources: await this.listOf(info.id) };
  }

  /** The root sessions of this folder that reference the resource. A remote task never matches by path. */
  async find(rawParams: unknown) {
    const params = parseParams(resourceParamsSchemas.find, rawParams);
    const folder = resolve(params.cwd);
    const key = resourceReferenceKey(params.resource);
    const sessions = await this.deps.store.listSessions({
      directory: folder,
      limit: MAX_FIND_SESSIONS,
      roots: true,
      includeArchived: true,
    });
    const matches: Array<{ sessionId: string; title: string; updatedAt: string }> = [];
    for (const info of sessions) {
      if (!isLocalRootSessionOf(info, folder)) continue;
      const active = activeResourceAttachments(await this.entriesOf(info.id));
      if (active.some((item) => item.key === key))
        matches.push({ sessionId: String(info.id), title: info.title, updatedAt: new Date(info.time.updated).toISOString() });
    }
    return { key, sessions: matches.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)) };
  }

  private async requireSession(id: string, folder: string): Promise<SessionInfo> {
    const info = await this.deps.store.getSession(id as SessionId);
    if (!info || !isLocalRootSessionOf(info, resolve(folder)))
      throw new AcpError(AcpErrorCode.ResourceNotFound, `Session not found: ${id}`);
    return info;
  }

  private requireSave() {
    const save = this.deps.store.saveSessionEntry?.bind(this.deps.store);
    if (!save) throw new AcpError(AcpErrorCode.InternalError, "This session store cannot keep resource references.");
    return save;
  }

  private async entriesOf(id: SessionId): Promise<ResourceAttachmentEntry[]> {
    const read = this.deps.store.sessionEntries?.bind(this.deps.store);
    if (!read) throw new AcpError(AcpErrorCode.InternalError, "This session store cannot read resource references.");
    return (await read({ sessionID: id, type: SESSION_ENTRY_RESOURCE_ATTACHMENT })) as unknown as ResourceAttachmentEntry[];
  }

  private async listOf(id: SessionId) {
    return activeResourceAttachments(await this.entriesOf(id)).map((item) => ({
      key: item.key,
      resource: item.resource,
      addedAt: new Date(item.addedAt).toISOString(),
    }));
  }

  private serialized<T>(session: string, run: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(session) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(run);
    this.chains.set(session, next);
    return next.finally(() => {
      if (this.chains.get(session) === next) this.chains.delete(session);
    });
  }
}
