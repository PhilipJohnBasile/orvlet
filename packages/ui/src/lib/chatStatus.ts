import type { OrvletTaskRuntimeStatus } from "@orvlet/shared";

export function isChatTaskRunning(taskStatus: OrvletTaskRuntimeStatus) {
  // ChatView uses displayedStatus and the last message role to guess "whether you are thinking".
  // A task is clearly still creating/restoring/streaming; if the message list does not keep up, the shimmer will disappear prematurely.
  // Match the task check directly here, keeping the same "in operation" state group as the top Task StatusBadge.
  return taskStatus === "creating" || taskStatus === "restoring" || taskStatus === "streaming";
}
