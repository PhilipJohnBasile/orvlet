/**
 * "New task by Git remote" (specs/shortcuts-and-spotlight.md, row 1854): a window asks Root to select an open local
 * project and start a new-task draft there, optionally with text in it. The text is only a draft; Root never
 * submits it.
 */
export interface OpenProjectNewTaskRequest {
  workspacePath: string;
  /** Put into the new-task draft; never sent. */
  prompt?: string;
}

const EVENT = "orvlet:open-project-new-task";

export function requestOpenProjectNewTask(request: OpenProjectNewTaskRequest): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(EVENT, { detail: request }));
}

export function addOpenProjectNewTaskListener(listener: (request: OpenProjectNewTaskRequest) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail as Partial<OpenProjectNewTaskRequest> | null;
    if (!detail || typeof detail.workspacePath !== "string" || !detail.workspacePath.trim()) return;
    listener({
      workspacePath: detail.workspacePath,
      ...(typeof detail.prompt === "string" && detail.prompt.trim() ? { prompt: detail.prompt } : {}),
    });
  };
  window.addEventListener(EVENT, handler);
  return () => window.removeEventListener(EVENT, handler);
}
