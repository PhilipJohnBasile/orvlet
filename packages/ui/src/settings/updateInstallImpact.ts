import type { RemoteTarget } from "@orvlet/shared";
import type { SessionSummary } from "@orvlet/shared/orvlet-protocol-v4";
import type { WorkspaceTabState } from "@/store/tabStore.js";

type LiveIndex = {
  workspacePath: string;
  workspaceIdentity?: string;
  endpointKey?: string;
  sessions: readonly Pick<
    SessionSummary,
    "sessionId" | "title" | "phase" | "hasBackgroundWork" | "pendingInteraction" | "pendingInteractionSummary"
  >[];
};

type ConnectedWorkspaceTab = Pick<WorkspaceTabState, "remoteSessionId" | "remoteTarget">;

export interface UpdateInstallImpact {
  hosts: string[];
  tasks: Array<{ id: string; title: string; host?: string }>;
}

function sshTarget(target: RemoteTarget | undefined): Extract<RemoteTarget, { kind: "ssh" }> | undefined {
  if (target?.kind === "ssh") return target;
  if (target?.kind === "devcontainer") return target.sshTarget;
  return undefined;
}

function hostLabel(target: Extract<RemoteTarget, { kind: "ssh" }>): string {
  const host = target.host.includes(":") ? `[${target.host}]` : target.host;
  return `${target.username}@${host}${target.port && target.port !== 22 ? `:${target.port}` : ""}`;
}

export function buildUpdateInstallImpact(
  tabs: readonly ConnectedWorkspaceTab[],
  indexes: readonly LiveIndex[],
  connectedRemoteSessionIds: ReadonlySet<string>,
): UpdateInstallImpact {
  const hostBySessionId = new Map<string, string>();
  const hosts = new Set<string>();

  for (const tab of tabs) {
    if (!tab.remoteSessionId || !connectedRemoteSessionIds.has(tab.remoteSessionId)) continue;
    const target = sshTarget(tab.remoteTarget);
    if (!target) continue;
    const label = hostLabel(target);
    hostBySessionId.set(tab.remoteSessionId, label);
    hosts.add(label);
  }

  const seenTasks = new Set<string>();
  const tasks: UpdateInstallImpact["tasks"] = [];
  for (const index of indexes) {
    if (index.endpointKey && !connectedRemoteSessionIds.has(index.endpointKey)) continue;
    const workspaceKey = index.workspaceIdentity?.trim() || index.workspacePath;
    for (const session of index.sessions) {
      const pending = session.pendingInteractionSummary;
      const isLive =
        session.phase === "running" ||
        session.phase === "prewarming" ||
        session.hasBackgroundWork ||
        Boolean(session.pendingInteraction) ||
        Boolean(pending && (pending.permissionCount > 0 || pending.userInputCount > 0));
      if (!isLive) continue;
      const id = `${index.endpointKey ?? "__base__"}\0${workspaceKey}\0${session.sessionId}`;
      if (seenTasks.has(id)) continue;
      seenTasks.add(id);
      const host = index.endpointKey ? hostBySessionId.get(index.endpointKey) : undefined;
      tasks.push({ id, title: session.title || "Untitled task", ...(host ? { host } : {}) });
    }
  }

  return { hosts: [...hosts].sort((a, b) => a.localeCompare(b)), tasks };
}
