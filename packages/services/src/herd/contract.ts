/**
 * Herd module public contract (specs/herd.md, specs/herdr-integration.md): terminal agents from herdr
 * sessions (and, later, Orvlet's own runtime) owned by the Local Host. The renderer uses only this
 * interface; sockets, discovery and the live connection are internal.
 */
import type { Event } from "@orvlet/rpc";
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";
import type { HerdAgentStatus, HerdPaneView } from "./domain/herdView.js";

export type { HerdAgentStatus, HerdPaneView } from "./domain/herdView.js";
export { IHerdPaneService, type OrvletPaneView } from "./paneContract.js";

export interface HerdrSessionInfo {
  /** `default`, a named session, `HERDR_SOCKET_PATH` or `configured`. */
  session: string;
  socketPath: string;
  available: boolean;
  /** Why an unavailable socket was skipped. */
  reason?: "missing" | "not-a-socket" | "symlink" | "foreign-owner";
}

export type HerdrSessionState =
  | { status: "off" }
  | { status: "connecting" }
  | { status: "live"; panes: HerdPaneView[] }
  | { status: "disconnected"; reason: string; panes: HerdPaneView[] };

export interface HerdrSessionChange {
  socketPath: string;
  state: HerdrSessionState;
}

export interface IHerdService {
  /** herdr sockets found for this user; empty with the integration off. */
  listHerdrSessions(): Promise<HerdrSessionInfo[]>;
  /** Starts following a session (while watched) and returns its current state. */
  watchHerdrSession(params: { socketPath: string }): Promise<HerdrSessionState>;
  unwatchHerdrSession(params: { socketPath: string }): Promise<void>;
  reconnectHerdrSession(params: { socketPath: string }): Promise<void>;
  onDidChangeHerdrSession: Event<HerdrSessionChange>;
  /** Recent output as plain text (at most 500 lines). */
  readHerdrPane(params: { socketPath: string; paneId: string; lines?: number }): Promise<string>;
  /** Sends text the user confirmed; control characters are removed first. */
  sendHerdrPaneText(params: { socketPath: string; paneId: string; text: string }): Promise<void>;
  promptHerdrAgent(params: { socketPath: string; paneId: string; text: string }): Promise<void>;
  focusHerdrPane(params: { socketPath: string; paneId: string }): Promise<void>;

}

export const IHerdService = createServiceDescriptor<IHerdService>(ServiceChannels.Herd);
