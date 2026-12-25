// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Stored session identities of an embedded conversation (specs/embedded-chat-ui.md, "Sessions").
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface EmbedSessionRecord {
  sessionId: string;
  cwd: string;
  /** `workspaceIdentity?.trim() || cwd` of the policy that created the session. */
  workspaceIdentity: string;
  title?: string;
  createdAt: string;
  updatedAt: string;
}

export interface EmbedSessionStore {
  list(): Promise<EmbedSessionRecord[]>;
  put(record: EmbedSessionRecord): Promise<void>;
}

/** Records kept in memory only (they end with the process). */
export function memoryEmbedSessionStore(): EmbedSessionStore {
  const records = new Map<string, EmbedSessionRecord>();
  return {
    list: async () => [...records.values()].map((record) => ({ ...record })),
    put: async (record) => {
      records.set(record.sessionId, { ...record });
    },
  };
}

function isRecord(value: unknown): value is EmbedSessionRecord {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return ["sessionId", "cwd", "workspaceIdentity", "createdAt", "updatedAt"].every((key) => typeof entry[key] === "string" && entry[key] !== "") &&
    (entry.title === undefined || typeof entry.title === "string");
}

/**
 * Records in one JSON file (`{ version: 1, sessions: [...] }`), written atomically with mode 0600.
 * A file that exists but cannot be read or validated is never overwritten.
 */
export function fileEmbedSessionStore(path: string): EmbedSessionStore {
  let queue: Promise<unknown> = Promise.resolve();
  const read = async (): Promise<EmbedSessionRecord[]> => {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new Error("The session store cannot be read.");
    }
    try {
      const parsed = JSON.parse(text) as { version?: unknown; sessions?: unknown };
      if (parsed.version !== 1 || !Array.isArray(parsed.sessions) || !parsed.sessions.every(isRecord)) throw new Error("invalid");
      return parsed.sessions;
    } catch {
      throw new Error("The session store cannot be read.");
    }
  };
  const serialized = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };
  return {
    list: () => serialized(read),
    put: (record) =>
      serialized(async () => {
        const sessions = (await read()).filter((entry) => entry.sessionId !== record.sessionId);
        sessions.push({ ...record });
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        const temporary = `${path}.${randomUUID()}.tmp`;
        await writeFile(temporary, `${JSON.stringify({ version: 1, sessions }, null, 2)}\n`, { mode: 0o600 });
        await chmod(temporary, 0o600);
        await rename(temporary, path);
      }),
  };
}
