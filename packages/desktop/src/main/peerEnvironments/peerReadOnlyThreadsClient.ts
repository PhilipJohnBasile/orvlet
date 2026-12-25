/**
 * Client-side read-only thread listing for a linked peer environment
 * (specs/peer-environments.md, "Read-only remote thread browsing with one-click Connect").
 *
 * Fetches bounded, sanitized thread summaries over the pinned HTTPS route without mounting any
 * write session or watch, and qualifies every `workspaceIdentity` under the owning peer so
 * identical paths on different machines never merge.
 */
import {
  linkState,
  peerReadOnlyThreadsResponseSchema,
  qualifyPeerWorkspaceIdentity,
  type RemoteThreadsReadOnlyResult,
} from "@orvlet/shared/peer-environments";
import type { Live } from "./peerEnvironmentActions.js";
import type { PinnedResponse } from "./peerRoutes.js";

export async function listPeerRemoteThreadsReadOnly(
  environmentId: string,
  deps: {
    now: () => number;
    getLive: (id: string) => Live | undefined;
    call: (id: string, input: { method: "GET" | "POST"; path: string; timeoutMs?: number }) => Promise<PinnedResponse>;
  },
): Promise<RemoteThreadsReadOnlyResult> {
  const cleanId = environmentId.trim();
  const live = deps.getLive(cleanId);
  if (!live) {
    return {
      environmentId: cleanId,
      environmentName: cleanId,
      readOnly: true,
      connected: false,
      threads: [],
      truncated: false,
      error: "That environment is no longer saved.",
    };
  }
  const link = live.stored.link;
  if (link) {
    const state = linkState(link, deps.now());
    if (state !== "active") {
      return {
        environmentId: live.stored.id,
        environmentName: live.stored.name,
        readOnly: true,
        connected: false,
        threads: [],
        truncated: false,
        error: state === "revoked" ? "The link was revoked." : "The link expired.",
      };
    }
  }
  if (!live.manager.getActive()) {
    return {
      environmentId: live.stored.id,
      environmentName: live.stored.name,
      readOnly: true,
      connected: false,
      threads: [],
      truncated: false,
      error: "This environment is not connected.",
    };
  }
  const answer = await deps.call(live.stored.id, {
    method: "GET",
    path: "/api/v1/peer/threads",
    timeoutMs: 5_000,
  });
  if (!answer.ok) {
    return {
      environmentId: live.stored.id,
      environmentName: live.stored.name,
      readOnly: true,
      connected: false,
      threads: [],
      truncated: false,
      error: answer.error,
    };
  }
  if (answer.status === 403) {
    return {
      environmentId: live.stored.id,
      environmentName: live.stored.name,
      readOnly: true,
      connected: true,
      threads: [],
      truncated: false,
      error: "This machine does not have orchestration:read permission on that peer.",
    };
  }
  if (answer.status !== 200) {
    return {
      environmentId: live.stored.id,
      environmentName: live.stored.name,
      readOnly: true,
      connected: true,
      threads: [],
      truncated: false,
      error: `The peer answered ${answer.status}.`,
    };
  }
  const parsed = peerReadOnlyThreadsResponseSchema.safeParse(answer.body);
  if (!parsed.success) {
    return {
      environmentId: live.stored.id,
      environmentName: live.stored.name,
      readOnly: true,
      connected: true,
      threads: [],
      truncated: false,
      error: "The peer returned a thread list this app does not understand.",
    };
  }
  return {
    environmentId: live.stored.id,
    environmentName: live.stored.name,
    readOnly: true,
    connected: true,
    threads: parsed.data.threads.map((thread) => ({
      ...thread,
      workspaceIdentity: qualifyPeerWorkspaceIdentity(live.stored.id, thread.workspaceIdentity),
    })),
    truncated: parsed.data.truncated,
  };
}
