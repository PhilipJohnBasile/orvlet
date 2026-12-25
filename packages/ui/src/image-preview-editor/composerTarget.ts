import type { ImageComposerTarget } from "./contract.js";

const REQUEST_TARGET_EVENT = "orvlet:image-preview-composer-target";

interface TargetRequestDetail {
  target: ImageComposerTarget | null;
}

/**
 * Synchronously captures the active composer target before async PNG export begins so switching
 * conversations while exporting cannot append the image into another task.
 */
export function captureImageComposerTarget(
  events: EventTarget | undefined = typeof window !== "undefined" ? window : undefined,
): ImageComposerTarget | null {
  if (!events) return null;
  const detail: TargetRequestDetail = { target: null };
  events.dispatchEvent(new CustomEvent<TargetRequestDetail>(REQUEST_TARGET_EVENT, { detail }));
  return detail.target;
}

/**
 * Registers the active composer as the receiver for exported annotated images.
 * Disposing the returned cleanup immediately invalidates any previously captured handle.
 */
export function registerImageComposerTarget(
  target: ImageComposerTarget,
  events: EventTarget | undefined = typeof window !== "undefined" ? window : undefined,
): () => void {
  if (!events) return () => {};
  let active = true;
  const onRequest = (event: Event) => {
    const detail = (event as CustomEvent<TargetRequestDetail>).detail;
    if (!detail || detail.target) return;
    detail.target = {
      append: (file, editedSrc) => active && target.append(file, editedSrc),
    };
  };
  events.addEventListener(REQUEST_TARGET_EVENT, onRequest);
  return () => {
    active = false;
    events.removeEventListener(REQUEST_TARGET_EVENT, onRequest);
  };
}
