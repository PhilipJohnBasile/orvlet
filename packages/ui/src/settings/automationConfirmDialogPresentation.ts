/** Automation Only fixed sharing ConfirmDialog The exterior layer size, the interior style continues to be kept by shared components. */
export const AUTOMATION_CONFIRM_DIALOG_CONTENT_CLASS =
  "min-h-[180px] w-[min(448px,calc(100vw-2rem))] max-w-none";

// The reason for the merger: the remote end is supplemented with the long-text protection, but should not be associated with the local-confirmed window interior visual style.
export const AUTOMATION_CONFIRM_DIALOG_DESCRIPTION_CLASS =
  "line-clamp-3 break-words whitespace-pre-line";
