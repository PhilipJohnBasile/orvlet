import { Lock } from "lucide-react";
import { useTerminalReadingPassword } from "@/terminal/terminalPasswordPrompt.js";

/** Shown while a program in this terminal is reading a password; typed characters are not echoed. */
export function TerminalPasswordIndicator({ sessionId }: { sessionId: string }) {
  if (!useTerminalReadingPassword(sessionId)) return null;
  return (
    <div className="flex h-6 shrink-0 items-center justify-end border-b border-border px-2">
      <span
        data-terminal-password-entry=""
        role="status"
        aria-label="Password entry"
        title="A program is reading a password. What you type is not shown."
        className="pointer-events-none inline-flex items-center gap-1 rounded-full border border-info/40 bg-info/10 px-2 py-0.5 text-ui-xs text-info"
      >
        <Lock className="size-3" aria-hidden="true" />
        Password entry
      </span>
    </div>
  );
}
