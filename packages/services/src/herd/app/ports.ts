import type { HerdEventJournal } from "../domain/herdEventJournal.js";
// Ports the herd application layer depends on; adapters implement them (specs/herdr-integration.md).
import type { HerdrMethod, HerdrPushedEvent, HerdrResult } from "@orvlet/shared/herdr-protocol";
import type { HerdIdMap } from "../domain/herdIds.js";
import type { OrvletPaneView, PaneReport } from "./paneStatusTracker.js";

export interface HerdrConnection {
  request<M extends HerdrMethod>(
    method: M,
    params?: Record<string, unknown>,
    options?: { timeoutMs?: number },
  ): Promise<HerdrResult<M>>;
  onEvent(listener: (event: HerdrPushedEvent) => void): void;
  onClose(listener: (reason: { code: string; message: string }) => void): void;
  close(): void;
}

export interface HerdrSocketCandidate {
  session: string;
  path: string;
}

export type HerdrSocketCheck =
  | { ok: true }
  | { ok: false; reason: "missing" | "not-a-socket" | "symlink" | "foreign-owner" };

export interface HerdrPorts {
  listCandidates(): Promise<HerdrSocketCandidate[]>;
  /** Checked before every connection and retry: with the integration off nothing connects. */
  isEnabled?(): Promise<boolean>;
  checkSocket(path: string): Promise<HerdrSocketCheck>;
  connect(path: string): Promise<HerdrConnection>;
  setTimeout(callback: () => void, ms: number): { cancel(): void };
}

export interface HerdSocketBackend {
  /** Pane ids shared with the terminals' `ORVLET_HERD_PANE_ID`. */
  ids: HerdIdMap;
  /** The enabled socket server owns this journal; subscription clients only project it. */
  eventJournal?: HerdEventJournal;
  /** A fresh sample of the panes. */
  panes(): Promise<OrvletPaneView[]>;
  read(terminalId: string, lines: number): Promise<string>;
  send(terminalId: string, text: string): Promise<void>;
  report(terminalId: string, report: PaneReport): void;
  release(terminalId: string, source: string): void;
  /** Follows pane samples while subscribed; returns the disposer. */
  watch(listener: (panes: OrvletPaneView[]) => void): () => void;
  /** Row 2389: stop a resumable agent pane and keep its session and scrollback. */
  hibernate?(terminalId: string): Promise<import("@orvlet/shared").AgentHibernationOutcome>;
  /** Row 2389: hibernation records of this Host. */
  hibernated?(): Promise<import("@orvlet/shared").HibernatedAgentPane[]>;
  /** Row 2389: wake a record and start the resumed agent in a terminal of this Host. */
  wake?(id: string): Promise<import("@orvlet/shared").AgentWakeOutcome>;
}
