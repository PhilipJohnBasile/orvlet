import { randomUUID } from "node:crypto";
import { writeFile, mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { guardedSaveSchema, type GuardedSaveReply } from "@orvlet/shared/guarded-file-save";

async function atomicWrite(path: string, data: Uint8Array) {
  const temporary = await mkdtemp(join(dirname(path), ".orvlet-scene-save-"));
  try {
    const file = join(temporary, "scene");
    await writeFile(file, data, { flag: "wx", mode: 0o600 });
    await rename(file, path);
  } finally {
    await rm(temporary, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Main owns only bounded one-use native destination grants, never task or scene state. */
export function createGuardedFileSave(ports: {
  choose: (owner: string, suggestedName: string) => Promise<string | null>;
  isCurrent: (owner: string) => boolean;
  now?: () => number;
  write?: (path: string, data: Uint8Array) => Promise<void>;
}) {
  const grants = new Map<string, { owner: string; path: string; expires: number; bytes: number }>();
  const preparing = new Set<string>();
  const now = ports.now ?? Date.now;
  return async (owner: string, raw: unknown): Promise<GuardedSaveReply> => {
    const parsed = guardedSaveSchema.safeParse(raw);
    if (!parsed.success) return { success: false, error: "invalid_guarded_save" };
    for (const [ticket, grant] of grants)
      if (grant.expires <= now() || !ports.isCurrent(grant.owner)) grants.delete(ticket);
    const request = parsed.data;
    if (!ports.isCurrent(owner)) return { success: false, error: "stale_owner" };
    if (request.phase === "prepare-guarded") {
      if (
        preparing.has(owner) ||
        grants.size + preparing.size >= 32 ||
        [...grants.values()].some((grant) => grant.owner === owner)
      )
        return { success: false, error: "save_pending" };
      preparing.add(owner);
      try {
        const path = await ports.choose(owner, request.suggestedName);
        if (!path) return { success: false, canceled: true };
        if (!ports.isCurrent(owner)) return { success: false, error: "stale_owner" };
        const ticket = randomUUID();
        grants.set(ticket, { owner, path, expires: now() + 60_000, bytes: request.bytesLength });
        return { success: false, ticket };
      } finally {
        preparing.delete(owner);
      }
    }
    const grant = grants.get(request.ticket);
    if (!grant || grant.owner !== owner) return { success: false, error: "invalid_destination" };
    grants.delete(request.ticket);
    if (request.phase === "abort-guarded") return { success: false, canceled: true };
    if (grant.bytes !== request.data.byteLength)
      return { success: false, error: "invalid_guarded_save" };
    try {
      await (ports.write ?? atomicWrite)(grant.path, new Uint8Array(request.data));
      return { success: true, path: grant.path };
    } catch {
      return { success: false, error: "write_failed" };
    }
  };
}
