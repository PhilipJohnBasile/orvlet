import { readImportSyncSnapshotState } from "../imported-session-refresh.js";
import { coldTurnBriefEvents } from "../orvlet-protocol-v4/turn-briefs.js";
import { buildColdFileChangeSummaries } from "../orvlet-protocol-v4/cold-file-change-summaries.js";
import { loadPersistedConversationMaterialization, mergeColdConversationEvents } from "../orvlet-protocol-v4/cold-event-merge.js";
import type { SessionId } from "@orvlet/contracts";
import { resolveSessionModelContextWindow } from "./workspace-model-runtime.js";
import { listSessionSubagents, readSessionContextUsage } from "./server-operations.js";
import { readTurnInterruptionEntries, recordHasActiveTurn } from "./turn-interruption-host.js";
import { detectTurnInterruption } from "../orvlet-protocol-v4/turn-interruption.js";
import { describeInterruptedTurnFiles } from "./interrupted-files.js";
import type { V4GatewayHost } from "../orvlet-protocol-v4/v4-gateway.js";
import { sessionUsageSeedFromRuntimeContextUsage } from "./v4-bridge-model-selection.js";
import { replayDynamicWorkflowRunEvents, resolveConversationBackingRecord } from "./v4-bridge-file-replay.js";
import type { V4GatewayBridgeReferences } from "./v4-bridge-reference-contracts.js";

export function createV4GatewayHydrationHooks(deps: V4GatewayBridgeReferences): Pick<V4GatewayHost,
  | "loadPersistedEvents"
> {
  const { context, log } = deps;
  return {
    loadPersistedEvents: async (sessionId, persistedMessages) => {
      // dwf workflow actor / subagent This type detached live child No own
      // bootstrap record (The incident ingestDetachedLiveSession Going Dad record of sink and routing).
      // context.sessions.get not received record it cannot be returned directly synthesized:false —
      // Otherwise first subscribed performHydration will go"Keep the health live publisher"Returning early,
      // durable transcript three-source fusion is never implemented — only by live the event feeding projections will lose all
      // not to live Permanent forms of events. amend-resume Take the advance transcript The front line directly
      // Copy into session store to plant actor The meeting,
      // The front line is like this, so the side bar actor transcript Only this time live the increase;
      // After normal collapse recovery warm The window cannot be seen crash The previous actor The news.
      // Changed resolveConversationBackingRecord: child Not for themselves record During the time
      // parentID Fall to Dad record, Only share it event/artifact store, The incident is still clearly read
      // child own sessionId (script workflow child runtime Sharing the Father event store,
      // The incident according to child sessionId The archive, therefore sourceEventSeq Still is child The real water level.
      // The cost: contextWindow The mother is according to the father record Current model analysis actor Models, purely display layer disadvantages.
      const record = await resolveConversationBackingRecord(context, sessionId);
      if (!record) {
        // Warns when hydration finds no active runtime to diagnose lifecycle race conditions.
        context.logger?.warn("Orvlet Protocol v4 hydrate has no active runtime", {
          activeSessionCount: context.sessions.size,
          event: "orvlet_protocol.v4.hydrate_runtime_missing",
          module: "bootstrap.orvlet_protocol",
          phase: "loadPersistedEvents",
          sessionId,
        });
        return { events: [], synthesized: false, sourceEventSeq: 0 };
      }
      // message/part and session_entry During the period of reading live sink A new event can still be received.
      // gateway must know memory eventStore Take a quick photo raw cursor, can only supplement await within the window
      // The back and the transcript synthesized 1..N Stable and stable sequence runtime raw seq.
      // memory event store The elimination is finished turn The instant event, max(events.seq) Less than real
      // The signs have been eliminated delta being considered await The window end is restored. between two calls no await, Get is
      // The same moment consistency.
      const [liveEvents, sourceEventSeq] = await Promise.all([
        record.eventStore.getEvents(sessionId as SessionId),
        record.eventStore.getLatestSequenceNumber(sessionId as SessionId),
      ]);
      // workflow run The Cold Return: journal Return to progress
      // The event before the memory event — cold merge this type has been classified memory-only authority (in order) supplements),
      // Projects by the same reducer to the agreement,`workflowRuns` It is consistent before reboot.
      const replayed = await replayDynamicWorkflowRunEvents(context, sessionId, record, liveEvents);
      const events = replayed.length === 0 ? liveEvents : [...replayed, ...liveEvents];
      const store = context.deps.sessionStore;
      const source = await loadPersistedConversationMaterialization({
        memoryEvents: events,
        persistedMessages,
        sessionId,
        ...(store
          ? {
              store: {
                getSession: (id) => store.getSession(id),
                messages: (input) => store.messages(input),
                readTarget: (input) => store.readTarget(input),
                ...(store.sessionEntries
                  ? {
                      sessionEntries: (input) =>
                        store.sessionEntries!(input).catch((error) => {
                          context.logger?.warn("v4 hydrate session entries read failed", {
                            error: error instanceof Error ? error.message : String(error),
                            event: "orvlet_protocol.v4.hydrate_session_entries_failed",
                            module: "bootstrap.orvlet_protocol",
                          });
                          return [];
                        }),
                    }
                  : {}),
              },
            }
          : {}),
      });
      // live ModelComplete.fileChanges Only in memory events; cold merge to permanent
      // transcript The authority will reject the incident, and transcript There is no document summary field.
      // workspace checkpoint + artifact This is a continuous process, here is the user messageId
      // Repeat the summary and submit it transcript hydration Synthesized Composite ModelComplete.
      const fileChangeSummariesByMessageId = await buildColdFileChangeSummaries({
        events: source.memoryEvents,
        messageIds: source.messages.map((message) => String(message.info.id)),
        readArtifact: async (snapshotRef) =>
          (await record.app.readToolResultArtifact(snapshotRef)).content,
        onArtifactError: (messageId, error) =>
          context.logger?.warn("v4 cold file change artifact read failed", {
            error: error instanceof Error ? error.message : String(error),
            event: "orvlet_protocol.v4.hydrate_file_changes_failed",
            messageId,
            module: "bootstrap.orvlet_protocol",
            sessionId,
          }),
      });
      // Cold recovery transcript Not retaining the ability of the model, old hydration Fill yourself 20 and a thousand;
      // provider registry has been resume Before the synchronization is completed, it should be recovered/The current model after evasion is accurately valued.
      const contextWindow = resolveSessionModelContextWindow(context, record);
      const usageSeed = sessionUsageSeedFromRuntimeContextUsage(
        await readSessionContextUsage(context, sessionId, source.messages),
        contextWindow,
      );
      const merged = mergeColdConversationEvents({
        contextCapacityNoticeEntries: source.contextCapacityNoticeEntries,
        ...(source.inactiveTurnIds ? { inactiveTurnIds: source.inactiveTurnIds } : {}),
        contextWindow,
        fileChangeSummariesByMessageId,
        memoryEvents: source.memoryEvents,
        messages: source.messages,
        sessionId,
        goalVerificationEntries: source.goalVerificationEntries,
        ...(Object.prototype.hasOwnProperty.call(source, "target")
          ? { target: source.target }
          : {}),
      });
      for (const diagnostic of merged.diagnostics) {
        const fields = {
          ...diagnostic,
          event: "orvlet_protocol.v4.hydrate_three_source_merge",
          module: "bootstrap.orvlet_protocol",
          sessionId,
        };
        if (
          diagnostic.code === "cold_merge.ambiguous_legacy_turn_preserved" ||
          diagnostic.code === "cold_merge.memory_boundary_preserved" ||
          diagnostic.code === "cold_merge.unclassified_event_preserved"
        ) {
          context.logger?.warn("v4 hydrate preserved ambiguous cold fact", fields);
        } else {
          log?.debug("v4 hydrate merged duplicate cold facts", fields);
        }
      }
      // transcript can be recovered Agent row, But cannot prove child session It has fallen.
      // here is gateway of raw-event buffer Replacing the seeds of the test before producing, both excluding the old ghost quotes,
      // And to avoid asynchronous query overlaying seed The new arrived live spawn/stop.
      const subagents = await listSessionSubagents(
        context,
        { sessionId, endedLimit: 1 },
        persistedMessages,
      );
      // specs/interrupted-turns.md: the last turn of the store, unless it runs in this process.
      const detected = recordHasActiveTurn(record)
        ? null
        : detectTurnInterruption({
            messages: source.messages,
            entries: await readTurnInterruptionEntries(store, sessionId).catch(() => []),
          });
      // Output tails and files changed since the turn started (specs/interrupted-turns.md).
      const interruption = detected ? await describeInterruptedTurnFiles(context, sessionId, detected, source.messages) : null;
      const importSync = await readImportSyncSnapshotState(store, sessionId).catch(() => undefined);
      return {
        ...(importSync ? { importSync } : {}),
        events: [...merged.events, ...coldTurnBriefEvents(sessionId, source.messages, source.turnBriefEntries ?? [], source.memoryEvents, record.app.runtime.getPendingTurnBriefIds())],
        interruption,
        // Share this query results with synthetic events; not re-read another capacity in the subsequent recharge phase.
        usageSeed,
        // gateway The name of the old field is still called synthesized; The project has been made durable
        // transcript Heavy, need to be replaced ingest first built cold publisher.
        synthesized: merged.usedDurableTranscript,
        subagentsSeed: {
          revision: subagents.revision,
          childSessionIds: subagents.childSessionIds,
          running: subagents.running,
        },
        ...(source.sharedContextImport ? { sharedContextImport: source.sharedContextImport } : {}),
        sourceEventSeq,
      };
    },
  };
}
