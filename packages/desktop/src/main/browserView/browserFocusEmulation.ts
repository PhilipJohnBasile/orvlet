/**
 * Reference-counted `Emulation.setFocusEmulationEnabled` lifecycle for hidden/offscreen browser
 * guests (specs/browser-use.md, row 3292). While at least one agent command runs against a guest
 * that is not visible to the user, focus emulation stays enabled so Chromium continues painting
 * frames and dispatching `focus()` events; when active commands settle, focus emulation turns off
 * so idle hidden tabs can throttle normally.
 */

import type { BrowserWindowForTransparentBootstrap } from "./browserTransparentWindowBootstrap.js";

/** The pane reports selection, while Main knows whether its owner can actually be seen. */
export function isGuestVisibleToUser(
  selected: boolean | undefined,
  owner: BrowserWindowForTransparentBootstrap | null | undefined,
): boolean {
  if (!selected) return false;
  if (owner === undefined) return true;
  if (!owner || owner.isDestroyed()) return false;
  return owner.isVisible?.() !== false && owner.isMinimized?.() !== true && owner.getOpacity?.() !== 0;
}

export type FocusEmulationSend = (
  method: "Emulation.setFocusEmulationEnabled",
  params: { enabled: boolean },
) => Promise<unknown>;

export interface FocusEmulationLease {
  release(): Promise<void>;
}

export class BrowserGuestFocusEmulationController {
  private activeCount = 0;
  private focusEmulated = false;
  private chain: Promise<void> = Promise.resolve();

  get isFocusEmulated(): boolean {
    return this.focusEmulated;
  }

  get activeHoldCount(): number {
    return this.activeCount;
  }

  private enqueue(step: () => Promise<void>): Promise<void> {
    const next = this.chain.then(step, step);
    this.chain = next.catch(() => undefined);
    return next;
  }

  async acquire(
    send: FocusEmulationSend,
    options: { visibleToUser?: boolean } = {},
  ): Promise<FocusEmulationLease> {
    if (options.visibleToUser === true) {
      return { release: () => Promise.resolve() };
    }
    this.activeCount += 1;
    let released = false;
    await this.enqueue(async () => {
      if (this.activeCount <= 0 || this.focusEmulated) return;
      try {
        await send("Emulation.setFocusEmulationEnabled", { enabled: true });
        this.focusEmulated = true;
      } catch {
        // Debugger detached or unsupported; remain unfocused without failing the command.
      }
    });
    return {
      release: async () => {
        if (released) return;
        released = true;
        this.activeCount = Math.max(0, this.activeCount - 1);
        await this.enqueue(async () => {
          if (this.activeCount > 0 || !this.focusEmulated) return;
          this.focusEmulated = false;
          try {
            await send("Emulation.setFocusEmulationEnabled", { enabled: false });
          } catch {
            // Best-effort teardown when the guest or debugger is already gone.
          }
        });
      },
    };
  }

  reset(): void {
    this.activeCount = 0;
    this.focusEmulated = false;
  }
}
