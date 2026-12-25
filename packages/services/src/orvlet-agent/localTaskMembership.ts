// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import type { OrvletWorkspaceTaskListChanged } from "@orvlet/shared";
import type { IBroadcastService } from "../broadcast/broadcast.js";
import { localRuntimeRouteKey } from "./localRuntimePeerRouting.js";
import { createServiceLogger } from "../logger/serviceLogger.js";

type Workspace = { workspacePath: string; workspaceIdentity?: string };
export type MembershipTransport = Pick<IBroadcastService, "send" | "onMessage">;

const CHANNEL = "orvlet:local-task-membership";
const CHANGES = new Set<OrvletWorkspaceTaskListChanged["reason"]>([
  "task_archived", "task_unarchived", "task_pinned", "task_unpinned", "task_deleted", "auto_archive",
]);

function token(workspace: Workspace): string | undefined {
  const key = localRuntimeRouteKey(workspace);
  if (!key) return;
  return createHash("sha256").update(CHANNEL).update("\0").update(key).digest("hex");
}

/** Wake only matching lists. Every value, including archive state, comes from the local index. */
export function createLocalTaskMembership(transport: MembershipTransport) {
  const refresh = new Map<string, () => void>();
  const listener = transport.onMessage(({ channel, sourceWindowId, payload }) => {
    // send() also fans out within the sending Host, without a source window ID.
    if (channel !== CHANNEL || !sourceWindowId || typeof payload !== "string" || payload.length !== 64) return;
    refresh.get(payload)?.();
  });
  return {
    register(workspace: Workspace, invalidate: () => void) {
      const key = token(workspace);
      if (key) refresh.set(key, invalidate);
    },
    changed(workspace: Workspace, reason: OrvletWorkspaceTaskListChanged["reason"]) {
      if (!CHANGES.has(reason)) return;
      const payload = token(workspace);
      if (!payload) return;
      void transport.send({ channel: CHANNEL, payload }).catch(() => {
        createServiceLogger("task-index").warn(undefined, "Could not refresh a sibling window's task list.");
      });
    },
    dispose() {
      listener.dispose();
      refresh.clear();
    },
  };
}
