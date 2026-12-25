import type { SessionInfo, SharedContextImportCommitBundle, TaskImportCommitBundle, TaskImportRefreshBundle, SharedContextImportTransition } from "@orvlet/contracts";
import { ensureStorageKey } from "./content-cipher.js";
import * as messageRepository from "./repositories/messages.js";
import * as sessionEntryRepository from "./repositories/session-entries.js";
import * as sessionRepository from "./repositories/sessions.js";
import { SqliteSessionForks } from "./sqlite-session-forks.js";

export abstract class SqliteSessionImports extends SqliteSessionForks {
  async commitTaskImportBundle(bundle: TaskImportCommitBundle): Promise<SessionInfo> {
    return this.connectionAdmission.run(async () => {
      await ensureStorageKey(this.db);
      this.throwBeforeWrite();
      const { session, messages } = bundle;
      if (session.workspaceID?.trim() || session.parentID) throw new Error("Task import requires a new local root session");
      const messageIds = new Set<string>();
      const partIds = new Set<string>();
      for (const message of messages) {
        if (message.info.sessionID !== session.id || messageIds.has(message.info.id)) throw new Error("Task import message identity is invalid");
        messageIds.add(message.info.id);
        for (const part of message.parts) {
          if (part.sessionID !== session.id || part.messageID !== message.info.id || partIds.has(part.id)) throw new Error("Task import part identity is invalid");
          partIds.add(part.id);
        }
      }
      this.db.exec("begin immediate");
      try {
        if (sessionRepository.getSession(this.db, session.id)) throw new Error("Task import session already exists");
        for (const id of messageIds) {
          if (this.db.prepare("select id from message where id = ?").get(id)) throw new Error("Task import message already exists");
        }
        for (const id of partIds) {
          if (this.db.prepare("select id from part where id = ?").get(id)) throw new Error("Task import part already exists");
        }
        const created = sessionRepository.createSession(this.db, session);
        for (const message of messages) {
          await messageRepository.saveMessage(this.db, message.info);
          for (const part of message.parts) await messageRepository.savePart(this.db, part);
        }
        this.db.exec("commit");
        return created;
      } catch (error) {
        this.db.exec("rollback");
        throw error;
      }
    });
  }

  /** Refresh only the accepted local transcript snapshot; never overwrite continuations. */
  async commitTaskImportRefresh(bundle: TaskImportRefreshBundle): Promise<void> {
    return this.connectionAdmission.run(async () => {
      await ensureStorageKey(this.db);
      this.throwBeforeWrite();
      this.db.exec("begin immediate");
      try {
        const session = sessionRepository.getSession(this.db, bundle.sessionID);
        if (!session || session.workspaceID?.trim() || session.directory !== bundle.directory) {
          throw new Error("Imported source ownership does not match this local task.");
        }
        if (this.db.prepare("select 1 from turn_usage where session_id = ? and status = 'running' limit 1").get(bundle.sessionID) ||
            this.db.prepare("select 1 from session_target where session_id = ? and active_run_started_at is not null").get(bundle.sessionID) ||
            this.db.prepare("select 1 from session_input where session_id = ? and status = 'admitted' limit 1").get(bundle.sessionID)) {
          throw new Error("Close the running task before refreshing its imported source.");
        }
        const current = await messageRepository.messages(this.db, { sessionID: bundle.sessionID });
        if (JSON.stringify(current) !== JSON.stringify(bundle.expectedMessages)) {
          throw new Error("The task changed while its imported source was being read.");
        }
        if (current.some((message) => (message.info.role === "assistant" && message.info.time.completed === undefined) ||
          message.parts.some((part) => part.type === "tool" &&
          (part.state.status === "pending" || part.state.status === "running")))) {
          throw new Error("Close the running task before refreshing its imported source.");
        }
        if (bundle.provenance.sessionID !== bundle.sessionID ||
            bundle.provenance.id !== current[0]?.info.id) throw new Error("Invalid import provenance.");
        const ids = new Set<string>();
        const parts = new Set<string>();
        for (const message of bundle.messages) {
          if (message.info.sessionID !== bundle.sessionID || ids.has(message.info.id) ||
              this.db.prepare("select id from message where id = ?").get(message.info.id)) {
            throw new Error("Invalid refreshed message identity.");
          }
          ids.add(message.info.id);
          for (const part of message.parts) {
            if (part.sessionID !== bundle.sessionID || part.messageID !== message.info.id || parts.has(part.id) ||
                this.db.prepare("select id from part where id = ?").get(part.id)) throw new Error("Invalid refreshed part identity.");
            parts.add(part.id);
          }
        }
        for (const message of bundle.messages) {
          await messageRepository.saveMessage(this.db, message.info);
          for (const part of message.parts) await messageRepository.savePart(this.db, part);
        }
        await messageRepository.saveMessage(this.db, bundle.provenance);
        this.db.exec("commit");
      } catch (error) {
        this.db.exec("rollback");
        throw error;
      }
    });
  }

  async commitSharedContextImportBundle(
    bundle: SharedContextImportCommitBundle,
  ): Promise<SessionInfo> {
    return this.connectionAdmission.run(async () => {
      await ensureStorageKey(this.db);
      this.throwBeforeWrite();
      const { session, contextMessage, provenance } = bundle;
      if (
        String(contextMessage.info.sessionID) !== String(session.id) ||
        String(provenance.sessionID) !== String(session.id) ||
        // session_entry.id It is the whole key, saveSessionEntry of on conflict(id)
        // sets session_id Written by the post. provenance id If not included session The name space, the same
        // share Introduction to the second session will take away the first session items (Old session) transcript The silence is lost).
        // Here, the only writing entrance is to be a guardian, covering all the callers, and not just repair one building point.
        !provenance.id.includes(String(session.id)) ||
        contextMessage.info.role !== "user" ||
        contextMessage.info.visibility !== "model-only" ||
        contextMessage.info.source !== "shared_context"
      ) {
        throw new Error("Shared context import bundle identity is invalid");
      }
      this.db.exec("begin immediate");
      try {
        const existing = sessionRepository.getSession(this.db, session.id);
        if (existing) {
          const entry = sessionEntryRepository
            .sessionEntries(this.db, { sessionID: session.id, type: provenance.type })
            .find((candidate) => candidate.id === provenance.id);
          if (!entry) throw new Error("Shared context import session is incomplete");
          this.db.exec("commit");
          return existing;
        }
        const persisted = sessionRepository.createSession(this.db, session);
        await messageRepository.saveMessage(this.db, contextMessage.info);
        for (const part of contextMessage.parts) {
          await messageRepository.savePart(this.db, part);
        }
        sessionEntryRepository.saveSessionEntry(this.db, provenance);
        this.db.exec("commit");
        return persisted;
      } catch (error) {
        this.db.exec("rollback");
        throw error;
      }
    });
  }

  async transitionSharedContextImport(input: SharedContextImportTransition): Promise<boolean> {
    return this.connectionAdmission.run(async () => {
      await ensureStorageKey(this.db);
      this.throwBeforeWrite();
      this.db.exec("begin immediate");
      try {
        const entry = sessionEntryRepository
          .sessionEntries(this.db, { sessionID: input.sessionID, type: "v4/shared_context_import" })
          .find((candidate) => {
            const data = candidate.data;
            return Boolean(
              data &&
              typeof data === "object" &&
              !Array.isArray(data) &&
              (data as Record<string, unknown>).contextId === input.contextId,
            );
          });
        if (!entry) {
          this.db.exec("rollback");
          return false;
        }
        const data = entry.data as Record<string, unknown>;
        const expected = Array.isArray(input.expectedStatus)
          ? input.expectedStatus
          : [input.expectedStatus];
        if (!expected.includes(data.status as SharedContextImportTransition["status"])) {
          this.db.exec("rollback");
          return false;
        }
        sessionEntryRepository.saveSessionEntry(this.db, {
          ...entry,
          time: { ...entry.time, updated: Date.now() },
          data: {
            ...data,
            status: input.status,
            ...(input.sourceId ? { sourceId: input.sourceId } : {}),
          },
        });
        const contextMessage = (
          await messageRepository.messages(this.db, { sessionID: input.sessionID })
        ).find((message) => {
          const metadata = message.info.metadata;
          return Boolean(
            metadata &&
            typeof metadata === "object" &&
            (metadata as Record<string, unknown>).contextId === input.contextId,
          );
        });
        if (contextMessage) {
          await messageRepository.saveMessage(this.db, {
            ...contextMessage.info,
            metadata: {
              ...contextMessage.info.metadata,
              sharedContextStatus: input.status,
            },
          });
        }
        this.db.exec("commit");
        return true;
      } catch (error) {
        this.db.exec("rollback");
        throw error;
      }
    });
  }

}
