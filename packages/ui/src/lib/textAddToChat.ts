// Adds text to the focused composer of one project for the user to review and send; never submits
// (specs/terminal-workbench.md, "Failed commands"). When no composer of that project listens, the
// caller puts the text into the project's new-task draft instead. Pure DOM plumbing.

export const TEXT_ADD_TO_CHAT_EVENT = "orvlet:add-text-to-chat";

export interface TextAddToChatDetail {
  text: string;
  /** `workspaceIdentity?.trim() || workspacePath`; only a composer of this project takes the text. */
  workspaceKey: string;
}

export function isTextAddToChatEvent(event: Event): event is CustomEvent<TextAddToChatDetail> {
  if (event.type !== TEXT_ADD_TO_CHAT_EVENT || !("detail" in event)) return false;
  const detail = (event as CustomEvent<unknown>).detail as Partial<TextAddToChatDetail> | null;
  return typeof detail === "object" && detail !== null && typeof detail.text === "string" && typeof detail.workspaceKey === "string";
}

/** Dispatches a cancelable event; true when a composer took the text. */
export function requestTextAddToChat(detail: TextAddToChatDetail): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent<TextAddToChatDetail>(TEXT_ADD_TO_CHAT_EVENT, { detail, cancelable: true });
  return !window.dispatchEvent(event);
}

/** The composer text after appending `addition` on its own paragraph. */
export function appendComposerText(current: string, addition: string): string {
  const trimmed = current.replace(/\s+$/, "");
  return trimmed ? `${trimmed}\n\n${addition}` : addition;
}
