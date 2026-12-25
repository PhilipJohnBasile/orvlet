import type { RemoteTaskDetail } from "@orvlet/shared";
// Optional native capabilities injected into the shared listener. No task state is owned here.
import type { IncomingMessage, ServerResponse } from "node:http";
export interface RemoteMcpRouter {
  handle(request: IncomingMessage, response: ServerResponse, url: URL, source: string, expectedHost: string): Promise<boolean>;
}
export interface RemoteMcpService {
  start(): Promise<void>;
  stop(): void;
  readonly router: RemoteMcpRouter;
}
export type PinnedChromeState = "missing" | "downloading" | "ready" | "unsupported";
export interface PeerPhoneHosts {
  list(): { id: string; name: string; scopes: string[] }[];
  call(id: string, input: { method: "GET" | "POST"; path: string; body?: unknown; timeoutMs?: number }): Promise<
    { ok: true; status: number; body: unknown } | { ok: false; error: string }
  >;
}

export type RemoteTaskDetailState =
  | { state: "loading" }
  | { state: "ready"; detail: RemoteTaskDetail }
  | { state: "unavailable" };
