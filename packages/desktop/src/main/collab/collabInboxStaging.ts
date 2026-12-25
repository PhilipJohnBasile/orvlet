// Short-lived upload staging for the guest question inbox (specs/collab-guest-inbox-row3155.md).
// Main owns these native files only until one sharing window answers that the task's Local Host
// adopted them; the session end and every failure delete them. Only paths this object created can
// be deleted, so a picked user file can never be removed by the inbox.
import { randomUUID } from "node:crypto";
import { mkdir, readdir, rm, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface StagedInboxUploadFile {
  name: string;
  mediaType: string;
  bytes: number;
  data: Buffer;
}

interface StagedFileRecord {
  path: string;
  bytes: number;
}

export class CollabInboxStaging {
  private readonly sessions = new Map<string, Map<string, StagedFileRecord>>();
  private readonly requests = new Map<string, { sessionId: string; ids: string[] }>();

  constructor(
    private readonly rootDir: string,
    private readonly now: () => number = Date.now,
  ) {}

  totalPendingBytes(sessionId: string): number {
    const files = this.sessions.get(sessionId);
    if (!files) return 0;
    let total = 0;
    for (const file of files.values()) total += file.bytes;
    return total;
  }

  /** Writes a complete upload atomically under this session's request directory. */
  async stage(
    sessionId: string,
    requestId: string,
    files: readonly StagedInboxUploadFile[],
  ): Promise<Array<{ fileId: string; name: string; mediaType: string; bytes: number; path: string }>> {
    const directory = join(this.rootDir, sessionId, requestId);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const session = this.sessions.get(sessionId) ?? new Map<string, StagedFileRecord>();
    this.sessions.set(sessionId, session);
    const ids: string[] = [];
    try {
      const staged = [];
      for (const file of files) {
        const fileId = randomUUID();
        const path = join(directory, `${fileId}.bin`);
        await writeFile(path, file.data, { flag: "wx", mode: 0o600 });
        session.set(fileId, { path, bytes: file.bytes });
        ids.push(fileId);
        staged.push({ fileId, name: file.name, mediaType: file.mediaType, bytes: file.bytes, path });
      }
      this.requests.set(requestId, { sessionId, ids });
      return staged;
    } catch (error) {
      this.requests.delete(requestId);
      for (const id of ids) {
        const record = session.get(id);
        session.delete(id);
        if (record) await unlink(record.path).catch(() => undefined);
      }
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** Deletes exactly the files of one request that are still present. */
  async discardRequest(sessionId: string, requestId: string): Promise<void> {
    const request = this.requests.get(requestId);
    if (!request || request.sessionId !== sessionId) return;
    this.requests.delete(requestId);
    const session = this.sessions.get(sessionId);
    if (!session) return;
    for (const id of request.ids) {
      const record = session.get(id);
      session.delete(id);
      if (record) await unlink(record.path).catch(() => undefined);
    }
    await rm(join(this.rootDir, sessionId, requestId), { recursive: true, force: true }).catch(() => undefined);
  }

  /** Ends one sharing session and deletes its whole staging tree. */
  async discardSession(sessionId: string): Promise<void> {
    this.sessions.delete(sessionId);
    for (const [requestId, request] of this.requests) {
      if (request.sessionId === sessionId) this.requests.delete(requestId);
    }
    await rm(join(this.rootDir, sessionId), { recursive: true, force: true }).catch(() => undefined);
  }

  /** A janitor for a crashed process's old staging directories; only under this object's root. */
  async discardOlderThan(maxAgeMs: number): Promise<void> {
    const entries = await readdir(this.rootDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const path = join(this.rootDir, entry.name);
      const info = await stat(path).catch(() => null);
      if (info && this.now() - info.mtimeMs > maxAgeMs) await rm(path, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
