// Text of the first-model download on the Your Mac card (specs/onboarding.md, "Honest download feedback",
// first-run stream rank 14). Pure.
import type { OrvletEngineDownload } from "@orvlet/shared/orvlet-engine";
import { OFFLINE_ERROR_CODE, OFFLINE_ERROR_MESSAGE } from "@orvlet/shared/offline-mode";
import { firstRunText as t } from "@/onboarding/firstRunText.js";

/** Polls in a row without the download's record before the card treats it as failed. */
export const FIRST_MODEL_MISSING_POLLS = 5;
/** The engine's own error may be 8,192 characters; the card shows at most this many. */
export const FIRST_MODEL_ERROR_MAX_CHARS = 600;

export const FIRST_MODEL_REMOVED_MESSAGE = t("firstRun.download.removed");
/** Work offline lives in Settings → Privacy & network and in the app menu (specs/offline-mode.md, "The switch"). */
export const FIRST_MODEL_OFFLINE_MESSAGE = t("firstRun.download.offline");

/** What the engine record says about the running download, for the card's progress line. */
export interface FirstModelDownloadStatus {
  readonly phase: OrvletEngineDownload["phase"];
  readonly receivedBytes: number;
  readonly totalBytes: number;
  /** Null when the engine has not reported a rate, or it is zero. */
  readonly bytesPerSecond: number | null;
}

function isOfflineRefusal(message: string): boolean {
  return message.includes(OFFLINE_ERROR_MESSAGE) || message.includes(OFFLINE_ERROR_CODE) || /working offline/iu.test(message);
}

/** A plain lead-in plus the engine's own error, capped; the offline refusal names the Work offline switch. */
export function describeFirstModelFailure(lead: string, engineError: string | null | undefined): string {
  const detail = engineError?.trim() ?? "";
  if (detail && isOfflineRefusal(detail)) return FIRST_MODEL_OFFLINE_MESSAGE;
  if (!detail) return t("firstRun.download.failureNoDetail", { lead });
  const capped = detail.length > FIRST_MODEL_ERROR_MAX_CHARS ? `${detail.slice(0, FIRST_MODEL_ERROR_MAX_CHARS - 1)}…` : detail;
  return t("firstRun.download.failureWithDetail", { lead, detail: capped });
}

function formatBytes(bytes: number): string {
  if (bytes >= 1000 ** 3) return t("firstRun.download.sizeGb", { value: (bytes / 1000 ** 3).toFixed(1) });
  if (bytes >= 1000 ** 2) return t("firstRun.download.sizeMb", { value: Math.round(bytes / 1000 ** 2) });
  return t("firstRun.download.sizeKb", { value: Math.max(0, Math.round(bytes / 1000)) });
}

function formatTimeLeft(seconds: number): string {
  if (seconds < 60) return t("firstRun.download.lessThanMinute");
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return t("firstRun.download.minutesLeft", { minutes });
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? t("firstRun.download.hoursMinutesLeft", { hours, minutes: rest }) : t("firstRun.download.hoursLeft", { hours });
}

/**
 * The progress line from the engine record: received and total size, the rate and the time left. Time
 * left is computed here from `bytesPerSecond` (the record has no such field) and shown only with a
 * non-zero rate; the verifying phase reads "Checking the download…".
 */
export function describeFirstModelProgress(status: FirstModelDownloadStatus | null | undefined): string {
  if (!status) return t("firstRun.download.starting");
  if (status.phase === "verifying") return t("firstRun.download.verifying");
  if (status.totalBytes <= 0) return status.phase === "queued" ? t("firstRun.download.waiting") : t("firstRun.download.starting");
  const received = Math.min(status.receivedBytes, status.totalBytes);
  const percent = Math.round((received / status.totalBytes) * 100);
  const parts = [
    t(status.phase === "paused" ? "firstRun.download.pausedAt" : "firstRun.download.percent", { percent }),
    t("firstRun.download.ofTotal", { received: formatBytes(received), total: formatBytes(status.totalBytes) }),
  ];
  if (status.phase !== "paused" && status.bytesPerSecond && status.bytesPerSecond > 0) {
    parts.push(t("firstRun.download.rate", { rate: formatBytes(status.bytesPerSecond) }));
    parts.push(formatTimeLeft((status.totalBytes - received) / status.bytesPerSecond));
  }
  return parts.join(" · ");
}
