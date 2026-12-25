// Durable resource references on a stored task (specs/client-protocol-extensions.md, row 1832).
// Pure: no I/O. A reference points at something outside the conversation (a pull request, an issue,
// a web page or a file). Attaching one never changes history or the resource itself.
import { z } from "zod";

/** Session entry type of one attached reference (session store, `runtime/` namespace). */
export const SESSION_ENTRY_RESOURCE_ATTACHMENT = "runtime/resource_attachment" as const;

/** A task carries at most this many active references. */
export const MAX_RESOURCE_ATTACHMENTS = 100;

const forgeName = z.string().min(1).max(100).regex(/^[A-Za-z0-9_.-]+$/u);
const forgeHost = z.string().min(1).max(255).regex(/^[A-Za-z0-9.-]+$/u);

const forgeResource = {
  host: forgeHost,
  owner: forgeName,
  repo: forgeName,
  number: z.number().int().positive().max(10_000_000),
};

export const resourceReferenceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("pull_request"), ...forgeResource }).strict(),
  z.object({ kind: z.literal("issue"), ...forgeResource }).strict(),
  z.object({ kind: z.literal("url"), url: z.string().url().max(2048) }).strict(),
  z.object({ kind: z.literal("file"), path: z.string().min(1).max(2048) }).strict(),
]);
export type ResourceReference = z.infer<typeof resourceReferenceSchema>;

/**
 * The stable identity of a reference: the same resource always has the same key, so adding it twice
 * is one reference and a lookup finds every task that references it. Forge names compare without case.
 */
export function resourceReferenceKey(resource: ResourceReference): string {
  switch (resource.kind) {
    case "pull_request":
    case "issue":
      return `${resource.kind}:${resource.host.toLowerCase()}/${resource.owner.toLowerCase()}/${resource.repo.toLowerCase()}#${resource.number}`;
    case "url": {
      const url = new URL(resource.url);
      url.hash = "";
      url.hostname = url.hostname.toLowerCase();
      return `url:${url.toString()}`;
    }
    case "file":
      return `file:${resource.path}`;
  }
}

/** The stored payload of one attachment entry. `removed` is a tombstone: the entry id is reused. */
export const resourceAttachmentEntryDataSchema = z
  .object({
    key: z.string().min(1).max(2200),
    resource: resourceReferenceSchema,
    removed: z.boolean().optional(),
  })
  .strict();
export type ResourceAttachmentEntryData = z.infer<typeof resourceAttachmentEntryDataSchema>;

export function resourceAttachmentEntryId(sessionId: string, key: string): string {
  return `resource:${sessionId}:${key}`;
}

/** The minimal entry shape this module reads and writes (structurally a `SessionEntryInfo`). */
export interface ResourceAttachmentEntry {
  id: string;
  sessionID: string;
  type: string;
  touchSession?: boolean;
  time: { created: number; updated: number };
  data: unknown;
}

export function buildResourceAttachmentEntry(input: {
  sessionId: string;
  resource: ResourceReference;
  removed?: boolean;
  now?: number;
  created?: number;
}): ResourceAttachmentEntry {
  const key = resourceReferenceKey(input.resource);
  const now = input.now ?? Date.now();
  return {
    id: resourceAttachmentEntryId(input.sessionId, key),
    sessionID: input.sessionId,
    type: SESSION_ENTRY_RESOURCE_ATTACHMENT,
    touchSession: false,
    time: { created: input.created ?? now, updated: now },
    data: { key, resource: input.resource, ...(input.removed ? { removed: true } : {}) },
  };
}

/** The active references of a session, oldest first; tombstoned and malformed entries are skipped. */
export function activeResourceAttachments(
  entries: readonly ResourceAttachmentEntry[],
): Array<{ key: string; resource: ResourceReference; addedAt: number }> {
  const active: Array<{ key: string; resource: ResourceReference; addedAt: number }> = [];
  for (const entry of entries) {
    if (entry.type !== SESSION_ENTRY_RESOURCE_ATTACHMENT) continue;
    const parsed = resourceAttachmentEntryDataSchema.safeParse(entry.data);
    if (!parsed.success || parsed.data.removed) continue;
    active.push({ key: parsed.data.key, resource: parsed.data.resource, addedAt: entry.time.created });
  }
  return active.sort((left, right) => left.addedAt - right.addedAt || left.key.localeCompare(right.key));
}

/** The active references of a session, copied for a fork: same references, new entry ids. */
export function resourceAttachmentEntriesForFork(
  entries: readonly ResourceAttachmentEntry[],
  childSessionId: string,
): ResourceAttachmentEntry[] {
  return activeResourceAttachments(entries).map((item) =>
    buildResourceAttachmentEntry({
      sessionId: childSessionId,
      resource: item.resource,
      created: item.addedAt,
      now: item.addedAt,
    }),
  );
}
