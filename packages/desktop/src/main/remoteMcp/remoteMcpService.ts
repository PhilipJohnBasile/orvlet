// Composition of the remote MCP endpoint (specs/remote-mcp-oauth.md): loads the sealed grant file
// once, owns the single `RemoteMcpOAuth`, exposes the router for the remote-control listener and
// the Settings operations (list, revoke). Main's remote-control controller creates one per app and
// calls `stop()` when the listener closes. Electron-free.
import type { McpAccessMode } from "@orvlet/shared/mcp-access";
import type { EncryptionPort } from "../remoteControl/remoteControlStore.js";
import { RemoteMcpGrantStore } from "./remoteMcpGrantStore.js";
import { RemoteMcpOAuth, type RemoteMcpGrantView } from "./remoteMcpOAuth.js";
import { createRemoteMcpRouter, type RemoteMcpRouter, type RemoteMcpRouterDeps } from "./remoteMcpRouter.js";

export interface RemoteMcpServiceDeps extends Omit<RemoteMcpRouterDeps, "oauth"> {
  filePath: string;
  encryption: EncryptionPort;
  now(): number;
  random?(bytes: number): Buffer;
  /** Settings refresh (grant list changed). */
  onChange?(): void;
}

export interface RemoteMcpService {
  /** Loads the grant file; idempotent. An unreadable file leaves the endpoint answering 503. */
  start(): Promise<void>;
  readonly router: RemoteMcpRouter;
  listGrants(): RemoteMcpGrantView[];
  /** The user chose a mode and projects for a client in Settings (row 3061). */
  setAccess(grantId: string, access: { mode: McpAccessMode; workspaces: readonly string[] }): Promise<boolean>;
  /** Immediate: the grant is gone and its in-flight calls are aborted before this resolves. */
  revoke(grantId: string): Promise<boolean>;
  /** Remote control turned off: every request ends, pending approvals and codes are dropped. */
  stop(): void;
  unavailableReason(): string | null;
}

export function createRemoteMcpService(deps: RemoteMcpServiceDeps): RemoteMcpService {
  const store = new RemoteMcpGrantStore(deps.filePath, deps.encryption);
  let oauth: RemoteMcpOAuth | null = null;
  let unavailable: string | null = "Remote MCP access is starting.";
  let starting: Promise<void> | null = null;

  const start = () => {
    starting ??= (async () => {
      const loaded = await store.load();
      if (loaded.kind === "unreadable") {
        unavailable = loaded.reason;
        return;
      }
      const owner = new RemoteMcpOAuth(
        {
          now: deps.now,
          ...(deps.random ? { random: deps.random } : {}),
          persist: (state) => store.save(state),
          ...(deps.onChange ? { onChange: deps.onChange } : {}),
        },
        loaded.kind === "loaded" ? loaded.state : null,
      );
      try {
        if (loaded.kind === "missing") await store.save(owner.snapshot());
        await owner.sweep();
      } catch {
        unavailable = "Approved MCP clients cannot be saved: OS credential storage is unavailable.";
        return;
      }
      oauth = owner;
      unavailable = null;
    })();
    return starting;
  };

  const router = createRemoteMcpRouter({
    ...deps,
    oauth: () => oauth ?? { unavailable: unavailable ?? "Remote MCP access is unavailable." },
  });

  return {
    start,
    router,
    listGrants: () => oauth?.listGrants() ?? [],
    setAccess: async (grantId, access) => (oauth ? oauth.setAccess(grantId, access) : false),
    revoke: async (grantId) => (oauth ? oauth.revoke(grantId) : false),
    stop: () => oauth?.abortAll(),
    unavailableReason: () => unavailable,
  };
}
