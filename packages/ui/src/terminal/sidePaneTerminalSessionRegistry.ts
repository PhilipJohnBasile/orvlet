// sidePaneTerminalSessionRegistry — module-level singleton that maintains side pane terminal sessions across workspace changes.
//
// If xterm, PTY, and subscriptions are owned by the TerminalSession component, they are disposed when the workspace changes,
// which closes the process and loses the history. By holding these resources in a module-level registry, the component is only responsible for display,
// allowing terminal sessions to survive workspace changes.
//
// Rationale (analogous to the bottom terminal, but different in shape):
//   the side pane terminal's xterm instance + PTY connection are **transferred to this module-level singleton**,
//   escaping the TerminalSession component's effect lifecycle. The component can be removed freely without touching xterm/PTY,
//   and when remounted with the same persistentKey (= tab.id), the hostEl is physically moved into the container.
//
// Not shared with the bottom terminal session.
// Only SidePaneTerminalPane accesses it via TerminalSession's persistentKey prop; the bottom side has no persistentKey,
// so it goes through TerminalSession's original effect path, completely bypassing the registry.

import type { FitAddon } from "@xterm/addon-fit";
import type { ITheme, Terminal as XTerm } from "@xterm/xterm";
import { uiMemoryDiagnosticsRegistry } from "@/lib/memoryDiagnostics.js";
import type { ScrollbackBudget } from "@/terminal/scrollbackBudget.js";

/**
 * Permanent resources for a side pane terminal session.
 *
 * - term/fitAddon: xterm instance (including scrollback history) + fit addon; reused when switching workspaces.
 * - terminalId: PTY id allocated by terminalService (the root shared service, local workspaces share baseServices).
 * - hostEl: the permanent container for term.open. It physically moves between stashDiv (hidden temporary storage) and the actual rendering container,
 *           and the xterm DOM tree moves with it; the term instance and scrollback are unchanged.
 * - dispose: the actual recycling (when the tab is closed) — kills the PTY + disposes xterm + disposes the subscriptions. Injected by the TerminalSession creator,
 *            so the registry does not depend on terminalService itself (the service is injected by the caller, not hard-coded here).
 */
export interface SidePaneTerminalSessionEntry {
  key: string;
  term: XTerm;
  fitAddon: FitAddon;
  /** Row 3198: the scrollback byte budget lives with the term, so a reused pane keeps its limit. */
  scrollbackBudget: ScrollbackBudget;
  terminalId: string;
  cwd: string;
  /**
   * The workspaceKey the terminal belongs to (= workspaceIdentity?.trim() || workspacePath).
   * Only used for bulk recycling by workspaceKey when a workspace tab is actually closed (parallel to the bottom terminal's openWorkspaceKeys and recycling).
   * Switching workspaces does not trigger recycling; a terminal is recycled only when its workspace is removed from openWorkspaceKeys.
   */
  workspaceKey: string;
  hostEl: HTMLDivElement;
  /**
   * The terminal profile theme returned by terminalService.create() (the user's terminal color configuration).
   * Bug background: the original implementation only stored terminalProfileThemeRef locally in the component, so it was destroyed when the component was removed;
   * when a new component mounted, the ref was replaced with undefined, and the recycling observer combined undefined with the base theme, losing the profile theme.
   * Moving ownership here lets the profile theme share the same permanent owner as term/PTY, so it is not lost when reused across component lifecycles.
   */
  profileTheme?: ITheme;
  /** The theme was imported explicitly (row 2387): its background/foreground also apply. */
  profileThemeExplicit?: boolean;
  /** Whether the shell has a foreground child program, asked before the tab closes (specs/terminal-close-confirmation.md). */
  foregroundProcess?: () => Promise<{ busy: boolean; name: string | null }>;
  /** true dispose: kills the PTY + disposes xterm + disposes the subscriptions + removes hostEl. Injected by the creator (the TerminalSession persistentKey path). */
  dispose: () => void;
}

// Module level state: transition workspace, by trans React The component tree is permanent.
const sessions = new Map<string, SidePaneTerminalSessionEntry>();
// Memory Diagnostic Calculator: Permanent xterm There is no limit to the number of instances, first down the log.
uiMemoryDiagnosticsRegistry.register("xterm", () => ({ sessions: sessions.size }));

// Hidden storage container: storage detached of hostEl, Avoid being React Remove the rendering container when the band is destroyed xterm DOM.
let stashDiv: HTMLDivElement | null = null;

function getStashDiv(): HTMLDivElement | null {
  // compatible with: SSR/web The test environment may not be document.
  if (typeof document === "undefined") return null;
  if (!stashDiv) {
    stashDiv = document.createElement("div");
    stashDiv.style.display = "none";
    stashDiv.setAttribute("data-side-pane-terminal-stash", "");
    document.body.appendChild(stashDiv);
  }
  return stashDiv;
}

function releaseEntry(key: string): void {
  const entry = sessions.get(key);
  if (!entry) return;
  sessions.delete(key);
  try {
    entry.dispose();
  } catch (error) {
    // Bug The explanation: dispose Inside murder PTY/The loss xterm, Theoretically, it should not be thrown; but even thrown can not block the lock tab The process,
    // Otherwise individual terminal release Unusual will lock the whole set of closures (Closing the rest)/All.) sweat the log and equate the bottom side to the error.
    // The risk: PTY It may be left, by terminalService disposeAll in host Recycled when leaving.
    if (typeof console !== "undefined") {
      // eslint-disable-next-line no-console
      console.warn("[sidePaneTerminalSessionRegistry] release dispose failed", error);
    }
  }
  entry.hostEl.remove();
}

/**
 * side pane terminal session Modular level of example.
 *
 * Do not directly create XTerm or call terminalService — resources are
 * created by TerminalSession through the persistentKey path, then
 * registered. The registry only handles access, DOM moving, and recycling,
 * coordinated with the service level.
 */
export const sidePaneTerminalSessionRegistry = {
  has(key: string): boolean {
    return sessions.has(key);
  },

  get(key: string): SidePaneTerminalSessionEntry | undefined {
    return sessions.get(key);
  },

  /** TerminalSession persistentKey After the first creation of resources, the entry to enter registry The permanent. */
  register(key: string, entry: SidePaneTerminalSessionEntry): void {
    sessions.set(key, entry);
  },

  /**
   * the entry.hostEl Physics is moving host The container ( attach).
   * xterm of .xterm DOM The tree followed hostEl move together, term The instance is unchanged; the caller is responsible after moving fitAddon.fit() Restore the size.
   */
  attachDom(key: string, host: HTMLElement): void {
    const entry = sessions.get(key);
    if (!entry) return;
    if (entry.hostEl.parentElement === host) return;
    host.appendChild(entry.hostEl);
  },

  /**
   * the entry.hostEl Moving back stashDiv (detach).
   * On component removal — do not dispose the term/PTY/subscription; resources
   * stay in the registry to be reused next time.
   */
  detachDom(key: string): void {
    const entry = sessions.get(key);
    if (!entry) return;
    const stash = getStashDiv();
    if (!stash) return;
    if (entry.hostEl.parentElement === stash) return;
    stash.appendChild(entry.hostEl);
  },

  /** Clearly closed side pane terminal tab Time: True dispose (Killed PTY + The loss xterm + dispose of the subscription). */
  release(key: string): void {
    releaseEntry(key);
  },

  /**
   * Recycling of quantities ( workspace tab when closed workspaceKey and filtered).
   * Comparison on the bottom Terminal.tsx of openWorkspaceKeys The logic of recycling.
   */
  releaseByPredicate(pred: (entry: SidePaneTerminalSessionEntry) => boolean): void {
    for (const [key, entry] of sessions) {
      if (pred(entry)) {
        releaseEntry(key);
      }
    }
  },

  /** Examples: All of the Tests session and removed stashDiv. */
  clearForTest(): void {
    for (const key of Array.from(sessions.keys())) {
      releaseEntry(key);
    }
    sessions.clear();
    if (stashDiv && typeof document !== "undefined") {
      stashDiv.remove();
      stashDiv = null;
    }
  },
};
