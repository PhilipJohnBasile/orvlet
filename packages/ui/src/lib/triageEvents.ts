/**
 * "Triage a problem" (specs/problem-triage.md): a window asks Root to open a project-less task whose draft
 * holds the local triage playbook. The text is only a draft; nothing is sent.
 */
export interface OpenTriageDraftRequest {
  playbook: string;
}

const EVENT = "orvlet:open-triage-draft";

export function requestOpenTriageDraft(request: OpenTriageDraftRequest): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(EVENT, { detail: request }));
}

export function addOpenTriageDraftListener(listener: (request: OpenTriageDraftRequest) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail as Partial<OpenTriageDraftRequest> | null;
    if (!detail || typeof detail.playbook !== "string" || !detail.playbook.trim()) return;
    listener({ playbook: detail.playbook });
  };
  window.addEventListener(EVENT, handler);
  return () => window.removeEventListener(EVENT, handler);
}
