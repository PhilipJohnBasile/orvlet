// Record projections and keys of the Local Host guest inbox (row 3155). Held paths stay inside the
// owner; the interface and event payloads never carry one.
import type {
  CollabInboxFileView,
  CollabInboxRequestView,
  CollabInboxTaskScope,
} from "@orvlet/shared/collab-inbox";

export interface HeldFile extends CollabInboxFileView {
  path: string;
}

export interface HeldRecord {
  commandId: string;
  requestId: string;
  sessionId: string;
  taskKey: string;
  task: CollabInboxTaskScope;
  guestId: string;
  guest: string;
  text: string;
  receivedAt: number;
  status: "held" | "sending";
  directory: string;
  files: HeldFile[];
}

export function taskKey(scope: CollabInboxTaskScope): string {
  const workspace = scope.workspaceIdentity?.trim() || scope.workspacePath;
  return `${workspace}\u0000${scope.remoteSessionId ?? ""}\u0000${scope.taskId}`;
}

export function requestView(record: HeldRecord): CollabInboxRequestView {
  return {
    requestId: record.requestId,
    sessionId: record.sessionId,
    guestId: record.guestId,
    guest: record.guest,
    text: record.text,
    receivedAt: record.receivedAt,
    status: record.status,
    files: record.files.map(({ path: _path, ...file }) => file),
  };
}
