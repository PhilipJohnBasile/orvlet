// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Session stores for embedded agents (specs/sdk-session-storage.md). An adapter runs in this
// process and decides where session snapshots live; Orvlet never uploads them.
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

/** A stored session as the agent exports it (version 1). Treat `messages` as opaque. */
export interface OrvletSessionSnapshot {
  version: 1;
  sessionId: string;
  cwd: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: unknown[];
  modelSelection?: { providerId: string; modelId: string; [key: string]: unknown };
}

export interface OrvletSessionStore {
  /** The stored snapshot, or null for an unknown session. */
  load(sessionId: string): Promise<OrvletSessionSnapshot | null>;
  save(snapshot: OrvletSessionSnapshot): Promise<void>;
}

const SESSION_ID = /^sess_[A-Za-z0-9_-]{1,200}$/u;

export function isOrvletSessionSnapshot(value: unknown): value is OrvletSessionSnapshot {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return entry.version === 1 && typeof entry.sessionId === "string" && SESSION_ID.test(entry.sessionId) &&
    typeof entry.cwd === "string" && typeof entry.title === "string" &&
    typeof entry.createdAt === "string" && typeof entry.updatedAt === "string" && Array.isArray(entry.messages);
}

/** Snapshots kept in memory only (they end with the process). */
export function memorySessionStore(): OrvletSessionStore {
  const snapshots = new Map<string, string>();
  return {
    load: async (sessionId) => {
      const text = snapshots.get(sessionId);
      return text ? (JSON.parse(text) as OrvletSessionSnapshot) : null;
    },
    save: async (snapshot) => {
      snapshots.set(snapshot.sessionId, JSON.stringify(snapshot));
    },
  };
}

/**
 * One `<sessionId>.json` file per session in `directory` (mode 0700), written atomically with mode
 * 0600. A file that exists but cannot be read or validated is reported, never overwritten silently.
 */
export function jsonFileSessionStore(directory: string): OrvletSessionStore {
  if (!isAbsolute(directory)) throw new Error("The session store directory must be an absolute path.");
  const fileOf = (sessionId: string) => {
    if (!SESSION_ID.test(sessionId)) throw new Error("The session id is invalid.");
    return join(directory, `${sessionId}.json`);
  };
  return {
    load: async (sessionId) => {
      let text: string;
      try {
        text = await readFile(fileOf(sessionId), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw new Error("The stored session cannot be read.");
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error("The stored session cannot be read.");
      }
      if (!isOrvletSessionSnapshot(parsed) || parsed.sessionId !== sessionId) {
        throw new Error("The stored session cannot be read.");
      }
      return parsed;
    },
    save: async (snapshot) => {
      const path = fileOf(snapshot.sessionId);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = `${path}.${randomUUID()}.tmp`;
      await writeFile(temporary, `${JSON.stringify(snapshot)}\n`, { mode: 0o600 });
      await chmod(temporary, 0o600);
      await rename(temporary, path);
    },
  };
}
