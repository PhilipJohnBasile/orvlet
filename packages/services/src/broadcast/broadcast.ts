import type { Event } from "@orvlet/rpc";
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

/**
 * Broadcast message
 *
 * Used to synchronize window state: emitted from the Renderer, then host → main → other host → matched Renderer.
 */
export interface BroadcastMessage {
  /** The channel name, like "state:theme", "state:locale" */
  channel: string;
  /** News Load */
  payload: unknown;
  /** The sender's source window ID (filled by BroadcastHub; the receiver can use it to skip itself) */
  sourceWindowId?: number;
}

/** Temporary reservation claimed through the window's opaque key; the token is used for a safe commit/release. */
export interface BroadcastClaimLease {
  key: string;
  token: string;
}

export type BroadcastClaimAcquireResult =
  | { status: "acquired"; lease: BroadcastClaimLease }
  | { status: "busy"; retryAfterMs: number }
  | { status: "committed" }
  | { status: "unavailable" };

/**
 * Broadcasting service interface
 *
 * The path: Renderer → (RPC call) → Host → (parentPort) → Main(BroadcastHub)
 *       → (postMessage) → other Host → (RPC event onMessage) → matched Renderer
 */
export interface IBroadcastService {
  /** Send a broadcast message */
  send(message: BroadcastMessage): Promise<void>;
  /** Apply for the token to get a temporary reservation; when busy, retry after retryAfterMs. */
  acquireClaim(key: string): Promise<BroadcastClaimAcquireResult>;
  /** The reservation submitted to the application process; claimed permanently for the process lifetime. */
  commitClaim(lease: BroadcastClaimLease): Promise<void>;
  /** Releases via token a reservation that was not yet committed; arriving late with the token does not affect the eventual winner. */
  releaseClaim(lease: BroadcastClaimLease): Promise<void>;
  /** Atomically claims an opaque key in the current application process; for the same key, only the first call returns true. */
  tryClaim(key: string): Promise<boolean>;
  /** Broadcast from other windows */
  onMessage: Event<BroadcastMessage>;
}

export const IBroadcastService = createServiceDescriptor<IBroadcastService>(
  ServiceChannels.Broadcast,
);
