// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

/**
 * The desktop-host side of supervised browser sessions (specs/browser-use.md, "Attention
 * supervision (row 1531)"). Owns the single BrowserAttentionOwner for this Host: answers Main's
 * trusted attention signals and the user's deliberate supervision controls, reports state back
 * to Main for the owner window's renderer, and persists enrollments so a restart restores them
 * paused ("restart") instead of dropping supervision silently.
 */
import { promises as fs } from "node:fs";
import { join } from "node:path";
import {
  hostBrowserAttentionControlMessageSchema,
  hostBrowserAttentionSignalMessageSchema,
  hostBrowserAttentionWindowMessageSchema,
} from "@orvlet/shared/validation";
import { HostResponseTypes } from "@orvlet/shared/channels";
import type { BrowserAttentionSupervisionState } from "@orvlet/shared/browser-use/attention-supervision";
import { BrowserAttentionOwner } from "@orvlet/services/browser/browserAttentionOwner";
import { createServiceLogger } from "@orvlet/services/logger/serviceLogger";

const logger = createServiceLogger("browser-attention-host");

const SNAPSHOT_FILE = "browser-attention-supervision.json";

export interface BrowserAttentionHostBridge {
  owner: BrowserAttentionOwner;
  handleSignal(message: unknown): void;
  handleWindow(message: unknown): void;
  handleControl(message: unknown): void;
  /** Pushes the session's current state to its window's renderer when it changed. */
  pushState(scope: { workspaceKey: string; workspaceIdentity?: string; remoteSessionId?: string; sessionId: string }): void;
}

export function browserAttentionSnapshotPath(dataRoot: string): string {
  return join(dataRoot, SNAPSHOT_FILE);
}

export function createBrowserAttentionHostBridge(deps: {
  postToMain: (message: {
    type: typeof HostResponseTypes.BrowserAttentionState;
    windowId: number;
    requestId?: string;
    ok?: boolean;
    refusal?: string;
    state: BrowserAttentionSupervisionState;
  }) => void;
  dataRoot: string;
}): BrowserAttentionHostBridge {
  const owner = new BrowserAttentionOwner();
  const snapshotFile = browserAttentionSnapshotPath(deps.dataRoot);

  void (async () => {
    try {
      const raw = await fs.readFile(snapshotFile, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        // Restart drops live attention (fail closed): restored sessions start paused.
        owner.restoreSnapshot(
          parsed as Parameters<BrowserAttentionOwner["restoreSnapshot"]>[0],
        );
        logger.info(`restored ${parsed.length} supervised browser session(s), paused after restart`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        logger.warn("supervised browser session restore failed:", error);
      }
    }
  })();

  const persist = (): void => {
    void (async () => {
      try {
        await fs.writeFile(snapshotFile, JSON.stringify(owner.exportSnapshot()), "utf8");
      } catch (error) {
        logger.warn("supervised browser session persist failed:", error);
      }
    })();
  };

  // A trusted fact that changed a session's state is pushed to its window's renderer right
  // away (the paused bar must appear when the user leaves, not at the next control).
  const lastPushed = new Map<string, string>();
  const pushState = (
    scope: { workspaceKey: string; workspaceIdentity?: string; remoteSessionId?: string; sessionId: string },
  ): void => {
    const { windowId, state } = owner.stateOf(scope);
    if (windowId === undefined) return;
    const key = JSON.stringify([scope.remoteSessionId ?? "", scope.sessionId]);
    const serialized = JSON.stringify(state);
    if (lastPushed.get(key) === serialized) return;
    lastPushed.set(key, serialized);
    try {
      deps.postToMain({ type: HostResponseTypes.BrowserAttentionState, windowId, state });
    } catch (error) {
      logger.warn("browser attention state push failed:", error);
    }
  };

  owner.onChange = pushState;

  return {
    owner,
    handleSignal(message: unknown): void {
      const parsed = hostBrowserAttentionSignalMessageSchema.safeParse(message);
      if (!parsed.success) {
        logger.warn("invalid browser attention signal from Main");
        return;
      }
      const { signal, ...scope } = parsed.data;
      owner.noteSignal(scope, signal);
    },
    handleWindow(message: unknown): void {
      const parsed = hostBrowserAttentionWindowMessageSchema.safeParse(message);
      if (!parsed.success) {
        logger.warn("invalid browser attention window message from Main");
        return;
      }
      owner.noteWindowAttention(
        parsed.data.windowId,
        parsed.data.attentive,
        parsed.data.departure,
      );
    },
    /** The owner's own transitions (a run ended, a step settled stale) also reach the bar. */
    pushState,
    handleControl(message: unknown): void {
      const parsed = hostBrowserAttentionControlMessageSchema.safeParse(message);
      if (!parsed.success) {
        logger.warn("invalid browser attention control from Main");
        return;
      }
      const { type: _type, ...control } = parsed.data;
      const outcome = owner.control(control);
      persist();
      lastPushed.set(JSON.stringify([control.remoteSessionId ?? "", control.sessionId]), JSON.stringify(outcome.state));
      try {
        deps.postToMain({
          type: HostResponseTypes.BrowserAttentionState,
          windowId: control.windowId,
          requestId: control.requestId,
          ...(outcome.ok ? { ok: true } : { ok: false }),
          ...(outcome.refusal ? { refusal: outcome.refusal } : {}),
          state: outcome.state,
        });
      } catch (error) {
        logger.warn("browser attention state report failed:", error);
      }
    },
  };
}
