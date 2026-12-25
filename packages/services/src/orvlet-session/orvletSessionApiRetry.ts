import {
  normalizeOrvletApiRetryStatus,
  isOrvletModelRetryRecoveryProgressPayload,
  resolveWorkspaceKey,
  type OrvletSessionApiRetryStatus,
  type OrvletSessionStateSnapshot,
  orvletApiRetryFromModelNetworkStatusPayload,
  orvletApiRetryFromStreamRecoveryPayload,
} from "@orvlet/shared";
import type { OrvletSessionServiceEvent, OrvletTaskTarget } from "#src/orvlet-session/orvletSession.js";

export function createOrvletSessionApiRetryRuntimeTracker(): {
  trackApiRetryFromSessionEvent: (
    params: OrvletTaskTarget,
    event: OrvletSessionServiceEvent,
  ) => OrvletSessionServiceEvent;
  withApiRetryRuntime: (snapshot: OrvletSessionStateSnapshot) => OrvletSessionStateSnapshot;
} {
  const apiRetryBySessionKey = new Map<string, OrvletSessionApiRetryStatus | null>();

  function trackApiRetryFromSessionEvent(
    params: OrvletTaskTarget,
    event: OrvletSessionServiceEvent,
  ): OrvletSessionServiceEvent {
    if (
      event.type === "session.event" &&
      (event.event.type === "session.updated" || event.event.type === "streamRecovery.updated")
    ) {
      // desktop-continuous of snapshot runtime Need to follow core recovery the progress;
      // Otherwise, when you cut back to the recovering session, you can only see the empty re-test status.
      const apiRetry = apiRetryFromSessionPayload(asRecord(event.event.payload));
      const key = sessionKey({
        workspacePath: params.workspacePath,
        workspaceIdentity: params.workspaceIdentity,
        sessionId: event.event.sessionId,
      });
      if (apiRetry !== undefined) {
        apiRetryBySessionKey.set(key, apiRetry);
      } else if (
        apiRetryBySessionKey.get(key) != null &&
        isOrvletModelRetryRecoveryProgressPayload(asRecord(event.event.payload))
      ) {
        // snapshot runtime and live UI To use the same restore boundaries of success;
        // retry attempt Start unclear, until the first model progress arrives, avoid re-connecting state flashing or cut back task The remains.
        apiRetryBySessionKey.set(key, null);
      }
      return event;
    }
    if (event.type === "snapshot") {
      return {
        ...event,
        snapshot: withApiRetryRuntime(event.snapshot),
      };
    }
    return event;
  }

  function withApiRetryRuntime(snapshot: OrvletSessionStateSnapshot): OrvletSessionStateSnapshot {
    const sessionId = snapshot.session?.sessionId;
    const workspacePath = snapshot.session?.workspace?.workspacePath;
    if (!sessionId || !workspacePath) {
      return snapshot;
    }
    const key = sessionKey({
      workspacePath,
      workspaceIdentity: snapshot.session.workspace.workspaceIdentity,
      sessionId,
    });
    if (snapshot.runtime?.apiRetry !== undefined) {
      apiRetryBySessionKey.set(key, snapshot.runtime.apiRetry);
      return snapshot;
    }
    if (snapshot.session.status === "completed" || snapshot.session.status === "error") {
      apiRetryBySessionKey.set(key, null);
      return {
        ...snapshot,
        runtime: {
          ...snapshot.runtime,
          apiRetry: null,
        },
      };
    }
    if (!apiRetryBySessionKey.has(key)) {
      return snapshot;
    }
    return {
      ...snapshot,
      runtime: {
        ...snapshot.runtime,
        // desktop-continuous The main path to read protocol snapshot time not passed task adapter.
        // Here is the subscribed network re-tested temporary status recovery snapshot, Cut back in operation task The Current turn At the bottom can continue to display re-test tips.
        apiRetry: apiRetryBySessionKey.get(key) ?? null,
      },
    };
  }

  function sessionKey(params: OrvletTaskTarget): string {
    return `${resolveWorkspaceKey(params)}\u0000${params.sessionId}`;
  }

  return {
    trackApiRetryFromSessionEvent,
    withApiRetryRuntime,
  };
}

function apiRetryFromSessionPayload(
  payload: Record<string, unknown>,
): OrvletSessionApiRetryStatus | null | undefined {
  if ("apiRetry" in payload) {
    return normalizeOrvletApiRetryStatus(payload.apiRetry);
  }
  const runtimeRetry = normalizeOrvletApiRetryStatus(asRecord(payload.runtime).apiRetry);
  if (runtimeRetry !== undefined) {
    return runtimeRetry;
  }
  const metaRetry = normalizeOrvletApiRetryStatus(asRecord(asRecord(payload._meta).orvlet).apiRetry);
  if (metaRetry !== undefined) {
    return metaRetry;
  }
  return (
    orvletApiRetryFromStreamRecoveryPayload(payload) ??
    orvletApiRetryFromModelNetworkStatusPayload(payload)
  );
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
