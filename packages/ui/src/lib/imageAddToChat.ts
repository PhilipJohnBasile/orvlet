// Adds an image file to the composer that currently listens for add-to-chat events (the focused
// task's composer), like a pasted image. Used by Appshots (specs/appshots.md) and by the Browser
// pane's Pick element crop (specs/browser-use.md). Pure DOM plumbing; no state is kept here.

export const IMAGE_ADD_TO_CHAT_EVENT = "orvlet:add-image-to-chat";

/** Raised by a composer once it listens for add-to-chat images, so captures that had no composer (a pending Appshot after a reload) can attach to it. */
export const IMAGE_COMPOSER_READY_EVENT = "orvlet:image-composer-ready";

export function announceImageComposerReady(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(IMAGE_COMPOSER_READY_EVENT));
}

export interface ImageAddToChatDetail {
  file: File;
  /**
   * Project identity (`workspaceIdentity?.trim() || workspacePath`). When set, only a composer of
   * that project takes the image; when absent (Appshots), the listening composer takes it.
   */
  workspaceKey?: string;
}

export function isImageAddToChatEvent(event: Event): event is CustomEvent<ImageAddToChatDetail> {
  if (event.type !== IMAGE_ADD_TO_CHAT_EVENT || !("detail" in event)) return false;
  const detail = (event as CustomEvent<unknown>).detail as Partial<ImageAddToChatDetail> | null;
  return (
    typeof detail === "object" &&
    detail !== null &&
    typeof File !== "undefined" &&
    detail.file instanceof File &&
    (detail.workspaceKey === undefined || typeof detail.workspaceKey === "string")
  );
}

/** Dispatches a cancelable event; true when a composer took the image. */
export function requestImageAddToChat(detail: ImageAddToChatDetail): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent<ImageAddToChatDetail>(IMAGE_ADD_TO_CHAT_EVENT, { detail, cancelable: true });
  return !window.dispatchEvent(event);
}

/** Whether a composer of `composerWorkspaceKey` should take this image. Pure. */
export function composerAcceptsImage(detail: ImageAddToChatDetail, composerWorkspaceKey: string): boolean {
  return detail.workspaceKey === undefined || detail.workspaceKey === composerWorkspaceKey;
}

/** Decodes base64 image data into a File for the composer. */
export function base64ImageToFile(data: string, mimeType: string, name: string): File {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new File([bytes], name, { type: mimeType });
}
