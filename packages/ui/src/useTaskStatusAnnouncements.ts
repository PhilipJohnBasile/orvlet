import { useEffect } from "react";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { announce } from "@/lib/liveAnnouncer.js";
import {
  describePermissionRequest,
  formatPermissionSummary,
} from "@/lib/permissionPresentation.js";
import {
  collectTaskStatusAnnouncements,
  formatTaskStatusAnnouncement,
  type TaskStatusMemory,
} from "@/lib/taskStatusAnnouncements.js";
import { listLiveSessionsIndexes, observeAllSessionsIndexes } from "@/v4/sessionsIndexRegistry.js";

type Format = ReturnType<typeof useOrvletIntl>["intl"]["formatMessage"];

// One observer per window, however many App instances (workspace tabs) mount the hook.
let mountCount = 0;
let stopObserver: (() => void) | null = null;
let currentFormat: Format | null = null;

function startObserver(): () => void {
  const memory: TaskStatusMemory = new Map();
  const update = () => {
    const format = currentFormat;
    const announcements = collectTaskStatusAnnouncements(memory, listLiveSessionsIndexes());
    if (!format) return;
    for (const item of announcements) {
      const { message, politeness } = formatTaskStatusAnnouncement(item, format, (toolName) =>
        formatPermissionSummary(describePermissionRequest({ toolName, input: undefined }), format),
      );
      announce(message, politeness);
    }
  };
  update();
  return observeAllSessionsIndexes(update);
}

/** Speaks approval requests and finished, stopped or failed runs (specs/keyboard-navigation.md). */
export function useTaskStatusAnnouncements(): void {
  const { intl } = useOrvletIntl();
  useEffect(() => {
    currentFormat = intl.formatMessage;
    mountCount += 1;
    stopObserver ??= startObserver();
    return () => {
      mountCount -= 1;
      if (mountCount === 0) {
        stopObserver?.();
        stopObserver = null;
        currentFormat = null;
      }
    };
  }, [intl]);
}
