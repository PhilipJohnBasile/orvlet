export function isCoarseTouchDevice(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }

  return window.matchMedia("(hover: none) and (pointer: coarse)").matches;
}

export function shouldRestoreChatInputFocusAfterPickerClose({
  isCoarseTouchDevice: coarseTouch,
}: {
  isCoarseTouchDevice: boolean;
}): boolean {
  // After the touch device shuts the tool bar layer, if you continue to send the focus back contenteditable,
  // The system’s soft keyboard will again explode and cover the remote control interface; the desktop end will still retain the keyboard flow to continue to enter after closing.
  return !coarseTouch;
}
