import type { ReactNode } from "react";
import { AlertDialogHost } from "@/AlertDialogHost.js";
import { ConfirmDialogHost } from "@/ConfirmDialog.js";
import { EnvironmentRunOutputDialog } from "@/environments/EnvironmentRunOutputDialog.js";

export function RootShell({ children }: { children: ReactNode }) {
  // Web Remote control cannot be fixed in the mobile browser 100vh,
  // Address bar collection will allow the bottom input area to be cut out of the viewing gate; root nodes change the dynamic viewing gate height.
  return (
    <div className="relative h-dvh">
      {children}
      <AlertDialogHost />
      <ConfirmDialogHost />
      {/* Worktree setup/cleanup output opened from toasts (specs/worktrees.md). */}
      <EnvironmentRunOutputDialog />
    </div>
  );
}
