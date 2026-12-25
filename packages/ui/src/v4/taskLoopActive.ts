// Task-loop active flag for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only checks
// the task loop status; no pane state is written.
import { isTaskLoopActive } from "@orvlet/shared";

export interface TaskLoopActiveInput {
  taskLoop: { status: Parameters<typeof isTaskLoopActive>[0] } | null | undefined;
}

export function resolveTaskLoopActive({ taskLoop }: TaskLoopActiveInput) {
  const taskLoopActive = Boolean(taskLoop && isTaskLoopActive(taskLoop.status));
  return { taskLoopActive };
}
