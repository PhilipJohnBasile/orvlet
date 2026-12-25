// SessionDataLayer (the data layer).
// Map<topic, SessionStore>; unclear what's going on; lifecycle = reference count:
// Pane references exist → subscribe; drop to zero → delayed unsubscribe (keep-warm, preventing drag/cut pane flicker).
// One instance corresponds to one host connection; switching workspace is handled by the shell layer.
// Map<workspaceKey, SessionDataLayer>; workspace is not perceived at this level.
import { ConversationProjectionStore } from "./conversationProjectionStore.js";
import { shouldExposeE2EStoreBridge } from "./e2eStoreBridge.js";
import {
  FocusRankedSnapshotCoalescer,
  type FocusRankedCoalescerStats,
  type SessionFocusRank,
} from "./focusRankedSnapshotCoalescer.js";
import { conversationTopic, type ConversationTransport } from "./transport.js";
import { logger } from "./logger.js";
import type { CommandsQueryParams, CommandsQueryResult } from "@orvlet/shared/orvlet-protocol-v4";

/** The pane holding the lease; release and wait. */
/** How the data layer acquired this entry; a local lifecycle fact, not a telemetry trigger. */
type SessionOpenKind = "keep_warm" | "warm" | "cold";

export interface SessionLease {
  readonly sessionId: string;
  readonly store: ConversationProjectionStore;
  /** The lifecycle is determined by data layer projection, avoiding a pane's first render when the snapshot is still empty. */
  readonly openKind: SessionOpenKind;
  /** The single clock starting point for a pane's Renderer acquisition. */
  readonly startedAt: number;
  release(): void;
}

interface SessionDataLayerOptions {
  transport: ConversationTransport;
  /** After references drop to zero, delayed unsubscribe window (ms); defaults to 30s. */
  keepWarmMs?: number;
  /** Coalescing window (ms) for visible-but-unfocused panes; defaults to 50 ms. */
  visibleUnfocusedCoalesceMs?: number;
  /** Coalescing window (ms) for background / keep-warm sessions or hidden windows; defaults to 250 ms. */
  backgroundCoalesceMs?: number;
}

const SESSION_DATA_LAYER_KEEP_WARM_MS = 30_000;
const E2E_SESSION_DATA_LAYER_KEEP_WARM_MS = 1_000;

function resolveSessionDataLayerKeepWarmMs(
  e2eStoreBridgeEnabled = shouldExposeE2EStoreBridge(),
): number {
  return e2eStoreBridgeEnabled
    ? E2E_SESSION_DATA_LAYER_KEEP_WARM_MS
    : SESSION_DATA_LAYER_KEEP_WARM_MS;
}

interface SessionEntry {
  store: ConversationProjectionStore;
  refCount: number;
  keepWarmTimer: ReturnType<typeof setTimeout> | null;
}

function monotonicNow(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

export class SessionDataLayer {
  private readonly transport: ConversationTransport;
  private readonly keepWarmMs: number;
  private readonly entries = new Map<string, SessionEntry>();
  private readonly coalescer: FocusRankedSnapshotCoalescer;
  private readonly offFrame: () => void;
  private disposed = false;

  constructor(options: SessionDataLayerOptions) {
    this.transport = options.transport;
    this.keepWarmMs = options.keepWarmMs ?? resolveSessionDataLayerKeepWarmMs();
    this.coalescer = new FocusRankedSnapshotCoalescer({
      visibleUnfocusedDelayMs: options.visibleUnfocusedCoalesceMs,
      backgroundDelayMs: options.backgroundCoalesceMs,
      onDeliver: (frame, context) => {
        this.entries.get(frame.topic)?.store.handleFrame(frame, context);
      },
    });
    // Connection layer: route frames through the focus-ranked coalescer so focused panes render
    // immediately while unfocused and background sessions coalesce intermediate deltas.
    this.offFrame = this.transport.onFrame((frame, context) => {
      if (!this.entries.has(frame.topic)) return;
      this.coalescer.accept(frame, context);
    });
  }

  /** Updates the focus priority for a subscribed session; promoting to focused flushes immediately. */
  setSessionFocusRank(sessionId: string, rank: SessionFocusRank): void {
    if (this.disposed) return;
    this.coalescer.setTopicFocusRank(conversationTopic(sessionId), rank);
  }

  /** Reports host window visibility (e.g. from document.visibilityState) for focus ranking. */
  setWindowVisible(visible: boolean): void {
    if (this.disposed) return;
    this.coalescer.setWindowVisible(visible);
  }

  /** Forces immediate delivery of any buffered coalesced frame for a session. */
  flushSession(sessionId: string): void {
    this.coalescer.flushTopic(conversationTopic(sessionId));
  }

  /** Read-only coalescer metrics for diagnostics and unit tests. */
  getCoalescerStats(): FocusRankedCoalescerStats {
    return this.coalescer.getStats();
  }

  /**
   * Get the session projection store. The first reference triggers subscribe (a newly opened pane subscribes once;
   * on upgrade or new device; repeated acquire shares the same store (readonly;
   * multiple panes in the same session = multiple views).
   */
  acquire(sessionId: string): SessionLease {
    if (this.disposed) {
      throw new Error("SessionDataLayer Released, no more acquire");
    }
    const topic = conversationTopic(sessionId);
    const startedAt = monotonicNow();
    let entry = this.entries.get(topic);
    let openKind: SessionOpenKind;
    if (entry) {
      openKind = entry.keepWarmTimer !== null ? "keep_warm" : "warm";
      entry.refCount++;
      if (entry.keepWarmTimer !== null) {
        clearTimeout(entry.keepWarmTimer);
        entry.keepWarmTimer = null;
      }
      // Returning from keep-warm immediately promotes the session and flushes any coalesced frame.
      this.coalescer.setTopicFocusRank(topic, "focused");
    } else {
      const store = new ConversationProjectionStore(topic, this.transport);
      entry = { store, refCount: 1, keepWarmTimer: null };
      this.entries.set(topic, entry);
      this.coalescer.setTopicFocusRank(topic, "focused");
      openKind = "cold";
      // Subscription failure is handled in store.state (status=error + retry()); it is not thrown here.
      void store.connect({ rendererPrepareStartedAt: startedAt });
    }
    logger.lifecycle.info("v4 session data lease acquired", {
      event: "v4.session_data.acquire",
      keepWarm: entry.keepWarmTimer !== null,
      module: "ui.v4.session_data_layer",
      openKind,
      refCount: entry.refCount,
      sessionId,
      status: "completed",
      topic,
    });

    let released = false;
    return {
      sessionId,
      store: entry.store,
      openKind,
      startedAt,
      release: () => {
        if (released) return;
        released = true;
        this.releaseEntry(topic);
      },
    };
  }

  /**
   * Drops a kept-warm projection that no pane uses (refCount 0) at once, so the next acquire
   * subscribes again. Used when the runtime dropped the task (specs/terminal-handoff.md).
   */
  evictIdle(sessionId: string): void {
    const topic = conversationTopic(sessionId);
    const entry = this.entries.get(topic);
    if (!entry || entry.refCount > 0) return;
    if (entry.keepWarmTimer !== null) clearTimeout(entry.keepWarmTimer);
    this.coalescer.removeTopic(topic);
    this.entries.delete(topic);
    void entry.store.close();
  }

  /** Currently active (including keep-warm) session count, test, and debut observation points. */
  get size(): number {
    return this.entries.size;
  }

  /** renderer pending-command registry exposed read-only at the account entry point; still reuses the same host connection as the layer. */
  queryCommands(params: CommandsQueryParams): Promise<CommandsQueryResult> {
    return this.transport.queryCommands(params);
  }

  private releaseEntry(topic: string): void {
    const entry = this.entries.get(topic);
    if (!entry) return;
    entry.refCount--;
    if (entry.refCount > 0 || this.disposed) {
      logger.lifecycle.info("v4 session data lease released", {
        event: "v4.session_data.release",
        module: "ui.v4.session_data_layer",
        refCount: entry.refCount,
        status: "completed",
        topic,
      });
      return;
    }
    // Closed pane ≠ stoped session: keep-warm drops priority to background so hidden sessions
    // coalesce rapid streaming deltas instead of waking renderer state on every token.
    this.coalescer.setTopicFocusRank(topic, "background");
    entry.keepWarmTimer = setTimeout(() => {
      this.coalescer.removeTopic(topic);
      this.entries.delete(topic);
      logger.lifecycle.info("v4 session data keep-warm expired", {
        event: "v4.session_data.keep_warm_expired",
        module: "ui.v4.session_data_layer",
        refCount: 0,
        status: "completed",
        topic,
      });
      void entry.store.close();
    }, this.keepWarmMs);
    // Keep-warm is opportunistic: it never keeps a Node process (tests, headless renderers) alive.
    (entry.keepWarmTimer as { unref?: () => void }).unref?.();
    logger.lifecycle.info("v4 session data lease released", {
      event: "v4.session_data.release",
      keepWarmMs: this.keepWarmMs,
      module: "ui.v4.session_data_layer",
      refCount: 0,
      status: "keep_warm",
      topic,
    });
  }

  /** Connecting to the destruction ( window/workspace to discharge). */
  dispose(): void {
    if (this.disposed) return;
    logger.lifecycle.info("v4 session data layer dispose started", {
      entryCount: this.entries.size,
      event: "v4.session_data.dispose.started",
      module: "ui.v4.session_data_layer",
      status: "started",
    });
    this.disposed = true;
    this.offFrame();
    this.coalescer.dispose();
    for (const entry of this.entries.values()) {
      if (entry.keepWarmTimer !== null) {
        clearTimeout(entry.keepWarmTimer);
      }
      void entry.store.close();
    }
    this.entries.clear();
    logger.lifecycle.info("v4 session data layer dispose completed", {
      event: "v4.session_data.dispose.completed",
      module: "ui.v4.session_data_layer",
      status: "completed",
    });
  }
}
