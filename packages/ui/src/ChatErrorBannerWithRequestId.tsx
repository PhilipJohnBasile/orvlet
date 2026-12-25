/**
 * ChatErrorBannerWithRequestId — the error banner plus the provider's request id of the session's
 * latest model request (specs/request-inspector.md, "Request id in the transcript"). The id comes
 * from the session debug rounds the developer tools already read; nothing new is logged or stored.
 */
import { useSessionDebug } from "@/hooks/useSessionDebug.js";
import type { SessionDebugNetworkEntry, SessionDebugRound } from "@orvlet/shared";
import { ChatErrorBanner } from "./ChatErrorBanner.js";

const REQUEST_ID_REFRESH_MS = 5000;

/**
 * The id of the request that failed: the newest failed attempt's id, but only when no later attempt
 * completed (so a retry that succeeded does not show the earlier failure's id on an unrelated error).
 */
export function failedProviderRequestId(entries: readonly SessionDebugNetworkEntry[]): string | undefined {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (!entry) continue;
    if (entry.statusType === "model_request_completed") return undefined;
    if (entry.statusType === "model_request_failed" && entry.providerRequestId?.trim()) return entry.providerRequestId.trim();
  }
  return undefined;
}

export function latestProviderRequestId(rounds: readonly SessionDebugRound[]): string | undefined {
  for (let i = rounds.length - 1; i >= 0; i -= 1) {
    const id = rounds[i]?.providerRequestId?.trim();
    if (id) return id;
  }
  return undefined;
}

type BannerProps = Parameters<typeof ChatErrorBanner>[0];

export function ChatErrorBannerWithRequestId({
  workspacePath,
  workspaceIdentity,
  sessionId,
  ...banner
}: Omit<BannerProps, "providerRequestId"> & {
  workspacePath: string;
  workspaceIdentity?: string;
  sessionId: string | null;
}) {
  const debug = useSessionDebug({
    workspacePath,
    workspaceIdentity,
    taskId: sessionId,
    intervalMs: REQUEST_ID_REFRESH_MS,
    skipWhenHidden: true,
  });
  return (
    <ChatErrorBanner {...banner} providerRequestId={failedProviderRequestId(debug.networkEntries) ?? latestProviderRequestId(debug.rounds)} />
  );
}
