import { lazy, Suspense, type ComponentProps } from "react";
import type { TerminalSession as TerminalSessionImpl } from "@/terminal/TerminalSession.js";

// xterm and its addons are about 280 KB of source that the empty composer never needs. The terminal view loads them
// the first time a terminal is shown (specs/resident-memory.md, row 2842).
const LoadedTerminalSession = lazy(async () => {
  const module = await import("@/terminal/TerminalSession.js");
  return { default: module.TerminalSession };
});

export function TerminalSession(props: ComponentProps<typeof TerminalSessionImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedTerminalSession {...props} />
    </Suspense>
  );
}
