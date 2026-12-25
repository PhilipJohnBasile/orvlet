import { isDeepStrictEqual } from "node:util";
import { admitTaskRead } from "./repositories/session-deletion-admission.js";
import type { CreateSessionInput, ForkCommitBundle, ForkCommitPreparation, ForkCommitResult, ConversationBranchCommitBundle, ForkChildSessionMetadata, SessionEntryInfo, SessionInfo } from "@orvlet/contracts";
import { cloneSessionTargetForFork } from "../session-target.js";
import { ensureStorageKey } from "./content-cipher.js";
import { commitConversationBranchBundle } from "./repositories/conversation-branch.js";
import * as messageRepository from "./repositories/messages.js";
import * as sessionEntryRepository from "./repositories/session-entries.js";
import * as sessionInputRepository from "./repositories/session-inputs.js";
import * as sessionRepository from "./repositories/sessions.js";
import { forkChildSessionId, assertForkBundleChildLocal } from "./fork-bundle-validation.js";
import { SqliteSessionConnection } from "./sqlite-session-connection.js";

export abstract class SqliteSessionForks extends SqliteSessionConnection {
  async createSession(input: CreateSessionInput): Promise<SessionInfo> {
    return this.connectionAdmission.run(async () => {
      await ensureStorageKey(this.db);
      this.throwBeforeWrite();
      return sessionRepository.createSession(this.db, input);
    });
  }

  async createSessionWithEntries(input: {
    entries: SessionEntryInfo[];
    session: CreateSessionInput;
  }): Promise<SessionInfo> {
    return this.connectionAdmission.run(async () => {
      await ensureStorageKey(this.db);
      this.throwBeforeWrite();
      let transactionStarted = false;
      try {
        this.db.exec("begin immediate");
        transactionStarted = true;
        if (sessionRepository.getSession(this.db, input.session.id)) {
          throw new Error(`Session already exists: ${input.session.id}`);
        }
        if (input.entries.some((entry) => entry.sessionID !== input.session.id)) {
          throw new Error("Initial session entries must belong to the new session");
        }
        const session = sessionRepository.createSession(this.db, input.session);
        for (const entry of input.entries) sessionEntryRepository.saveSessionEntry(this.db, entry);
        this.db.exec("commit");
        transactionStarted = false;
        return session;
      } catch (error) {
        if (transactionStarted) {
          try {
            this.db.exec("rollback");
          } catch {
            // Keep the original create/entry failure as the surfaced cause.
          }
        }
        throw error;
      }
    });
  }

  async createForkedSessionWithMetadata(
    input: CreateSessionInput,
    metadata: ForkChildSessionMetadata,
  ): Promise<SessionInfo> {
    return this.connectionAdmission.run(async () => {
      await ensureStorageKey(this.db);
      this.throwBeforeWrite();
      if (!input.parentID || String(input.parentID) !== metadata.parentSessionId) {
        throw new Error("Fork child metadata parent does not match session parentID");
      }
      const orderedMessageIds = metadata.forkTarget.orderedMessageIds;
      // compact Cover the first round query The time, input Pre-stability prefix is legal; boundaryMessageId still recorded
      // was edited input, Facts are placed, but are not copied child.
      const validBoundary =
        metadata.forkTarget.boundaryMessageId.trim().length > 0 &&
        (orderedMessageIds.length === 0 ||
          orderedMessageIds.at(-1) === metadata.forkTarget.boundaryMessageId);
      if (!metadata.sourceCommandId.trim() || !validBoundary) {
        throw new Error("Fork child metadata is invalid");
      }

      // command key is (parentSessionId, sourceCommandId); session_entry.id It is the whole key,
      // must be given parent Included id, Avoid two session properly recycled commandId The time covers the facts.
      const entryId = `v4_command_fact:child:${metadata.parentSessionId}:${metadata.sourceCommandId}`;
      this.db.exec("begin immediate");
      try {
        const existing = sessionEntryRepository
          .sessionEntries(this.db, {
            sessionID: input.parentID,
            type: "v4/command_fact",
          })
          .find((entry) => entry.id === entryId);
        if (existing) {
          const childSessionId = forkChildSessionId(existing);
          if (!childSessionId) {
            throw new Error(`Fork child command fact is corrupt: ${entryId}`);
          }
          const child = sessionRepository.getSession(this.db, childSessionId);
          if (!child) {
            throw new Error(`Fork child session is missing: ${childSessionId}`);
          }
          this.db.exec("commit");
          return child;
        }

        const child = sessionRepository.createSession(this.db, input);
        const now = Date.now();
        sessionEntryRepository.saveSessionEntry(this.db, {
          id: entryId,
          sessionID: input.parentID,
          type: "v4/command_fact",
          time: { created: now, updated: now },
          data: {
            source: "child",
            ack: {
              commandId: metadata.sourceCommandId,
              status: "accepted",
              revisionAtDecision: 0,
              result: { type: "forkAssistant", sessionId: String(child.id) },
            },
            metadata,
          },
        });
        this.db.exec("commit");
        return child;
      } catch (error) {
        this.db.exec("rollback");
        throw error;
      }
    });
  }

  async commitConversationBranchBundle(bundle: ConversationBranchCommitBundle): Promise<void> {
    return this.connectionAdmission.run(async () => {
      await ensureStorageKey(this.db);
      this.throwBeforeWrite();
      admitTaskRead(this.db, bundle.sessionID, this.taskConnectionToken);
      commitConversationBranchBundle(this.db, bundle);
    });
  }

  async commitForkBundle(bundle: ForkCommitBundle, preparation?: ForkCommitPreparation): Promise<ForkCommitResult> {
    return this.connectionAdmission.run(async () => {
      await ensureStorageKey(this.db);
      this.throwBeforeWrite();
      const { child, commandFact, initialInput } = bundle;
      if (
        !child.parentID ||
        String(child.parentID) !== commandFact.parentSessionId ||
        (initialInput && String(initialInput.sessionID) !== String(child.id)) ||
        commandFact.ack.commandId !== commandFact.sourceCommandId
      ) {
        throw new Error("Fork commit bundle identity is invalid");
      }
      const entryId = `v4_command_fact:child:${commandFact.parentSessionId}:${commandFact.sourceCommandId}`;
      this.db.exec("begin immediate");
      let preparationStarted = false;
      try {
        const existing = sessionEntryRepository
          .sessionEntries(this.db, {
            sessionID: child.parentID,
            type: "v4/command_fact",
          })
          .find((entry) => entry.id === entryId);
        if (existing) {
          const existingChildId = forkChildSessionId(existing);
          const existingChild = existingChildId
            ? sessionRepository.getSession(this.db, existingChildId)
            : null;
          if (!existingChild) throw new Error(`Fork bundle command fact is corrupt: ${entryId}`);
          this.db.exec("commit");
          return {...existingChild, commitDisposition: "replayed"};
        }

        if (bundle.scratchpadSource) {
          const source = bundle.scratchpadSource;
          const parent = sessionRepository.getSession(this.db, child.parentID);
          const row = (entry: SessionEntryInfo) => ({id: entry.id, sessionID: entry.sessionID, type: entry.type, time: entry.time, data: entry.data});
          if (source.sessionID !== child.parentID || !Array.isArray(source.entries) ||
              source.entries.some(entry => entry.sessionID !== child.parentID || entry.type !== "runtime/pipeline_scratchpad") ||
              !parent || !isDeepStrictEqual(parent.revert ?? null, source.expectedRevert) ||
              !isDeepStrictEqual(sessionEntryRepository.sessionEntries(this.db, {sessionID: child.parentID, type: "runtime/pipeline_scratchpad"}).map(row), source.entries.map(row))) {
            throw new Error("The fork scratchpad source or conversation branch changed before commit.");
          }
          for (const message of bundle.messages) {
            const checkpoint = message.info.anchor?.pipelineScratchpadBoundary;
            if (!checkpoint) continue;
            const entry = bundle.entries.find(entry => entry.id === `pipeline-scratchpad:${checkpoint.snapshotId}` && entry.sessionID === child.id && entry.type === "runtime/pipeline_scratchpad");
            const snapshot = entry?.data as {ownerSessionId?: string; snapshotId?: string; revision?: number} | undefined;
            if (checkpoint.ownerSessionId !== child.id || checkpoint.version !== 1 || !Number.isSafeInteger(checkpoint.revision) ||
                (checkpoint.snapshotId === null ? checkpoint.revision !== 0 : !snapshot || snapshot.ownerSessionId !== child.id || snapshot.snapshotId !== checkpoint.snapshotId || snapshot.revision !== checkpoint.revision)) {
              throw new Error("The fork scratchpad checkpoint has no exact child-owned snapshot.");
            }
          }
        }
        if (preparation) {
          preparationStarted = true;
          await preparation.prepare(AbortSignal.timeout(30_000));
        }
        assertForkBundleChildLocal(bundle);
        const persistedChild = sessionRepository.createSession(this.db, child);
        this.maybeThrowForkCommitFault("afterChild");
        for (const message of bundle.messages) {
          const messageSource = bundle.copySources?.messages[message.info.id];
          await messageRepository.saveMessage(
            this.db,
            message.info,
            messageSource ? { sessionID: child.parentID, id: messageSource } : undefined,
          );
          for (const part of message.parts) {
            const partSource = bundle.copySources?.parts[part.id];
            await messageRepository.savePart(
              this.db,
              part,
              partSource ? { sessionID: child.parentID, id: partSource } : undefined,
            );
          }
        }
        this.maybeThrowForkCommitFault("afterMessages");
        if (bundle.goal) {
          cloneSessionTargetForFork(this.db, {
            source: bundle.goal.source,
            sessionID: child.id,
            status: bundle.goal.status,
          });
        }
        this.maybeThrowForkCommitFault("afterGoal");
        for (const entry of bundle.entries) {
          sessionEntryRepository.saveSessionEntry(this.db, entry);
        }
        this.maybeThrowForkCommitFault("afterEntries");
        if (initialInput) {
          await sessionInputRepository.saveSessionInput(this.db, initialInput);
        }
        this.maybeThrowForkCommitFault("afterInput");
        const now = Date.now();
        sessionEntryRepository.saveSessionEntry(this.db, {
          id: entryId,
          sessionID: child.parentID,
          type: "v4/command_fact",
          time: { created: now, updated: now },
          data: {
            source: "child",
            ack: commandFact.ack,
            metadata: commandFact.metadata,
          },
        });
        this.maybeThrowForkCommitFault("afterCommandFact");
        this.maybeThrowForkCommitFault("beforeCommit");
        this.db.exec("commit");
        return {...persistedChild, commitDisposition: "committed"};
      } catch (error) {
        let compensationFailure: unknown;
        try { if (preparationStarted) await preparation!.rollback(); }
        catch (failure) { compensationFailure = failure; }
        finally { this.db.exec("rollback"); }
        if (compensationFailure) throw new AggregateError([error, compensationFailure], "The fork failed and workspace compensation was incomplete.", {cause: error});
        throw error;
      }
    }, true);
  }

  /** CLI transcript imports create only new rows, with rollback on any write failure. */
}
