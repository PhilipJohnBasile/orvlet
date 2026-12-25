import type { ComputerUsePermissionKind } from "@orvlet/shared";

/** The macOS permissions Settings → Computer Use lists (specs/computer-use.md). */
export const PERMISSIONS: Array<{ kind: ComputerUsePermissionKind; label: string; description: string }> = [
  {
    kind: "accessibility",
    label: "Accessibility",
    description: "Needed to read an app's controls and to click, type and scroll. macOS 27 lists this under Device Control and Data Access.",
  },
  {
    kind: "screenRecording",
    label: "Screen Recording",
    description:
      "Needed for window screenshots and window titles. After granting it, macOS may ask you to quit and reopen Orvlet.",
  },
];
