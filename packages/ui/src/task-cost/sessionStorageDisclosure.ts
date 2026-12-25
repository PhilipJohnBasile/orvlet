/**
 * `/session` "Retention" and "Encryption" rows (specs/model-cost-and-budgets.md, "/session";
 * specs/encrypted-storage.md; specs/temporary-chat.md; specs/task-history-deletion.md): what this
 * Mac's configuration does with the task's transcript and model input/output records. Each row is a
 * list of message ids (with values) so the copy stays in the locale file and the facts stay testable.
 */
import { useMemo } from "react";
import type { AppSettings } from "@orvlet/shared";
import type { EncryptedStorageStatus } from "@orvlet/services";
import { useEncryptedStorage } from "@/settings/EncryptedStorageSettings.js";

export interface SessionStorageFacts {
  /** The task is a temporary chat (specs/temporary-chat.md): deleted when it closes. */
  temporary: boolean;
  /** Settings → auto-archive: the number of days, or null while auto-archive is off. */
  autoArchiveDays: number | null;
  /** Settings → Keep complete model input/output. */
  modelIoFullRetention: boolean;
  /** This Mac's transcript encryption status; null while it loads, "unavailable" without a service. */
  encryption: EncryptedStorageStatus | null | "unavailable";
}

export interface DisclosureMessage {
  id: string;
  values?: Record<string, string>;
}

const integerFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

/** The sentences of the "Retention" row; null when this Mac does not know (a remote workspace). */
export function describeTranscriptRetention(facts: SessionStorageFacts | null, remote: boolean): DisclosureMessage[] | null {
  if (remote) return [{ id: "chat.sessionInfo.retention.remoteHost" }];
  if (!facts) return null;
  if (facts.temporary) return [{ id: "chat.sessionInfo.retention.temporary" }];
  const messages: DisclosureMessage[] = [{ id: "chat.sessionInfo.retention.untilDeleted" }];
  messages.push(
    facts.autoArchiveDays === null
      ? { id: "chat.sessionInfo.retention.autoArchiveOff" }
      : {
          id: "chat.sessionInfo.retention.autoArchiveOn",
          values: { days: integerFormat.format(facts.autoArchiveDays) },
        },
  );
  messages.push({
    id: facts.modelIoFullRetention
      ? "chat.sessionInfo.retention.modelIoFull"
      : "chat.sessionInfo.retention.modelIoBounded",
  });
  return messages;
}

/** The sentences of the "Encryption" row; null when the status is unknown here. */
export function describeTranscriptEncryption(facts: SessionStorageFacts | null, remote: boolean): DisclosureMessage[] | null {
  if (remote) return [{ id: "chat.sessionInfo.encryption.remoteHost" }];
  if (!facts || facts.encryption === "unavailable") return null;
  const encryption = facts.encryption;
  if (encryption === null) return [{ id: "common.loading" }];
  const conversion = encryption.conversion;
  if (conversion) {
    const direction = conversion.direction === "encrypt" ? "encrypt" : "decrypt";
    if (conversion.running) {
      return [
        conversion.total > 0
          ? {
              id: `chat.sessionInfo.encryption.${direction}ing.progress`,
              values: { done: integerFormat.format(conversion.done), total: integerFormat.format(conversion.total) },
            }
          : { id: `chat.sessionInfo.encryption.${direction}ing` },
        { id: "chat.sessionInfo.encryption.mixed" },
        { id: "chat.sessionInfo.encryption.modelIoPlain" },
      ];
    }
    return [
      { id: `chat.sessionInfo.encryption.${direction}ing.paused` },
      { id: "chat.sessionInfo.encryption.mixed" },
      { id: "chat.sessionInfo.encryption.modelIoPlain" },
    ];
  }
  if (encryption.mode === "plaintext") return [{ id: "chat.sessionInfo.encryption.off" }];
  if (!encryption.keyAvailable) {
    return [{ id: "chat.sessionInfo.encryption.keyUnavailable" }, { id: "chat.sessionInfo.encryption.modelIoPlain" }];
  }
  // What specs/encrypted-storage.md ("What is encrypted") covers, then its "Stays plaintext" list.
  return [
    { id: encryption.encryptTitles ? "chat.sessionInfo.encryption.onWithTitles" : "chat.sessionInfo.encryption.on" },
    { id: "chat.sessionInfo.encryption.onExceptions" },
    { id: "chat.sessionInfo.encryption.modelIoPlain" },
  ];
}

/**
 * This Mac's facts, read from the services in context (the dialog mounts it under the window's own
 * base services, so a remote tab never answers for this Mac); null until the settings load.
 */
export function useSessionStorageFacts(settings: AppSettings | null, temporary: boolean): SessionStorageFacts | null {
  const { service, status } = useEncryptedStorage();
  return useMemo(() => {
    if (!settings) return null;
    return {
      temporary,
      autoArchiveDays: settings.taskAutoArchiveEnabled === true ? (settings.taskAutoArchiveOlderThanDays ?? 7) : null,
      modelIoFullRetention: settings.modelIoFullRetentionEnabled === true,
      encryption: service ? status : "unavailable",
    };
  }, [settings, temporary, service, status]);
}
