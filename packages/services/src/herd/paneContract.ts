/**
 * Herd panes contract (specs/herd.md): Orvlet's own terminal panes with the coding agent in each and
 * its status, owned by the Local Host and sampled only while watched.
 */
import type { Event } from "@orvlet/rpc";
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";
import type { OrvletPaneView } from "./app/paneStatusTracker.js";

export type { OrvletPaneView } from "./app/paneStatusTracker.js";
/** Orvlet's own terminal panes with their agent and status, sampled while watched (specs/herd.md). */
export interface IHerdPaneService {
  watchOrvletPanes(): Promise<OrvletPaneView[]>;
  unwatchOrvletPanes(): Promise<void>;
  onDidChangeOrvletPanes: Event<OrvletPaneView[]>;
  /** Recent visible output of an Orvlet pane (at most 500 lines). */
  readOrvletPane(params: { terminalId: string; lines?: number }): Promise<string>;
  /** Sends confirmed text to an Orvlet pane (at most 2,000 characters, control characters removed). */
  sendOrvletPaneText(params: { terminalId: string; text: string }): Promise<void>;
  /** The user viewed the pane: a done agent becomes idle. */
  acknowledgeOrvletPane(params: { terminalId: string }): Promise<void>;
}

export const IHerdPaneService = createServiceDescriptor<IHerdPaneService>(ServiceChannels.HerdPanes);
