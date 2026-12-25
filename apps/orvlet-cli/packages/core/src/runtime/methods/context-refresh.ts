import { desktopContextPrefix } from "./desktop-skill-listing.js";
import { countContextPrefixMessages } from "../deps.js";
import type { Model } from "../deps.js";
import {
  systemReminderAttachmentEntry,
  type RuntimeMessageEntry,
} from "../../agent/message-history.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { promptSnapshotFor } from "../helpers/prompt-snapshot.js";
import { buildContextHistoryEntries } from "./context-history-entries.js";

export function rebuildContextPrefix(
  runtime: AgentRuntimeInternal,
  options: { model?: Model; turnRequestEntries?: readonly RuntimeMessageEntry[] } = {},
): readonly RuntimeMessageEntry[] {
  if (!runtime.contextBuilder || !runtime.contextInitialized) {
    // The first round context Before the start, model/outputStyle/language Changes can only be updated synchronic preview,
    // must not treat config-only fallback envInfo Writing config.envInfo. Otherwise true context source
    // will think envInfo It is provided by external display, jumping over the platform and git and detection.
    if (runtime.contextBuilder) {
      runtime.contextBuilder = runtime.createContextBuilderFromSnapshot(
        runtime.createConfigOnlyContextSnapshot(runtime.workingDirectory),
        runtime.memoryRoot,
        {
          memoryIndexContent: runtime.memoryIndexContent,
          model: options.model,
          persistEnvInfo: false,
        },
      );
    }
    return options.turnRequestEntries ?? runtime.messageHistory.borrowReadOnlyRuntimeEntries();
  }

  const contextSnapshot =
    runtime.contextSourceSnapshot ??
    runtime.createConfigOnlyContextSnapshot(runtime.workingDirectory);
  runtime.contextBuilder = runtime.createContextBuilderFromSnapshot(
    contextSnapshot,
    runtime.memoryRoot,
    { memoryIndexContent: runtime.memoryIndexContent, model: options.model },
  );
  const effectiveContextResult = runtime.contextBuilder.build();
  // When a main-session prompt snapshot matches this model and user prompt profile digest, replay
  // its frozen leading system messages byte-for-byte while preserving meta-user attachments.
  const snapshot = promptSnapshotFor(runtime, options.model);
  const prefix = desktopContextPrefix(runtime, effectiveContextResult);
  const contextEntries: RuntimeMessageEntry[] = snapshot
    ? [
        ...snapshot.system.map((message): RuntimeMessageEntry => ({ message: structuredClone(message) })),
        ...prefix.metaUserAttachments.map((attachment) =>
          systemReminderAttachmentEntry(attachment.source, attachment.content),
        ),
      ]
    : buildContextHistoryEntries(prefix);
  const canonicalEntries = runtime.messageHistory.borrowReadOnlyRuntimeEntries();
  const canonicalConversationEntries = canonicalEntries.slice(
    countContextPrefixMessages(canonicalEntries),
  );

  runtime.latestContextBuildResult = effectiveContextResult;
  runtime.messageHistory.replaceMessages([...contextEntries, ...canonicalConversationEntries]);

  const turnEntries = options.turnRequestEntries;
  if (!turnEntries) return runtime.messageHistory.borrowReadOnlyRuntimeEntries();
  return [...contextEntries, ...turnEntries.slice(countContextPrefixMessages(turnEntries))];
}
