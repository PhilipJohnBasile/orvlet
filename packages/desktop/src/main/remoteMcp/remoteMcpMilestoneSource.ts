import { isAbsolute } from "node:path";
import type { MessageChannelMain, MessagePortMain, UtilityProcess } from "electron";
import {
  MCP_MILESTONE_PORT,
  MilestoneRequestError,
  milestonePortReplySchema,
  type MilestonePage,
  type MilestonePoll,
  type MilestonePortOpen,
  type MilestoneRead,
  type MilestoneSource,
} from "@orvlet/shared/mcp-events-publisher";

type HostRoute = { host: Pick<UtilityProcess, "postMessage">; workspaceKeys: ReadonlySet<string> };

/** The renderer publishes local folders only. A remote attachment has a separate Host and index. */
export function windowMilestoneRoutes(
  windows: readonly { id: number; webContents: { id: number } }[],
  hostsByContents: ReadonlyMap<number, HostRoute["host"]>,
  localFoldersByWindow: ReadonlyMap<number, ReadonlySet<string>>,
): HostRoute[] {
  return windows.flatMap((window) => {
    const host = hostsByContents.get(window.webContents.id);
    if (!host) return [];
    const folders = localFoldersByWindow.get(window.id) ?? [];
    return [{ host, workspaceKeys: new Set([...folders].filter(isAbsolute)) }];
  });
}

export function createRemoteMcpMilestoneSource(
  routes: () => readonly HostRoute[],
  createChannel: () => MessageChannelMain,
): MilestoneSource {
  const connect = (operation: MilestonePortOpen["operation"], query: MilestonePoll, scope: readonly string[]) => {
    const requested = query.arguments?.workspaceKey;
    if (requested && scope.length > 0 && !scope.includes(requested)) {
      throw new MilestoneRequestError(-32024, "This grant does not include the requested workspace.");
    }
    const workspaces = requested ? [requested] : [...scope];
    const hosts = routes();
    const matching = workspaces.length === 0 ? hosts
      : hosts.filter(({ workspaceKeys }) => workspaces.some((key) => workspaceKeys.has(key)));
    // A cursor belongs to one owner epoch. A single window still needs an exact match for
    // every scoped key. Only an unrestricted read can omit workspace registration entirely.
    const [selected] = matching;
    if (!selected || matching.length > 1 || workspaces.some((key) => !selected.workspaceKeys.has(key))) {
      throw new MilestoneRequestError(-32026, "Select a workspace with one active milestone owner.", { feature: "workspaceKey" });
    }
    const { port1, port2 } = createChannel();
    try {
      selected.host.postMessage({ type: MCP_MILESTONE_PORT, operation, query, workspaces } satisfies MilestonePortOpen, [port2]);
      port1.start();
      return port1;
    } catch (error) {
      port1.close();
      port2.close();
      throw error;
    }
  };

  return {
    async poll(read, workspaces, signal) {
      signal.throwIfAborted();
      const port = connect("poll", read, workspaces);
      try {
        const first = await nextPage(port, AbortSignal.any([signal, AbortSignal.timeout(5000)]));
        if (!first) throw new MilestoneRequestError(-32603, "The milestone owner is unavailable.");
        return first;
      } finally {
        port.close();
      }
    },
    async *follow(read: MilestoneRead, workspaces, signal, ownerClosed) {
      if (signal.aborted) return;
      // `heartbeatMs` paces the SSE frames in this process only. The Host's strict port schema rejects unknown keys, so it never crosses.
      const { heartbeatMs: _heartbeatMs, ...hostRead } = read as MilestoneRead & { heartbeatMs?: number };
      const port = connect("follow", hostRead, workspaces);
      const gone = new AbortController();
      const closed = () => {
        gone.abort();
        ownerClosed?.();
      };
      port.once("close", closed);
      const live = AbortSignal.any([signal, gone.signal]);
      try {
        let page = await nextPage(port, AbortSignal.any([live, AbortSignal.timeout(5000)]));
        while (page && !live.aborted) {
          yield page;
          if (live.aborted) return;
          page = await nextPage(port, live);
        }
      } finally {
        port.off("close", closed);
        port.close();
      }
    },
  };
}

function nextPage(port: MessagePortMain, signal: AbortSignal) {
  return new Promise<MilestonePage | null>((resolve, reject) => {
    signal.throwIfAborted();
    const cleanup = () => {
      signal.removeEventListener("abort", aborted);
      port.off("message", message);
      port.off("close", closed);
    };
    const aborted = () => {
      cleanup();
      reject(signal.reason);
    };
    const closed = () => {
      cleanup();
      resolve(null);
    };
    const message = ({ data }: { data: unknown }) => {
      cleanup();
      const reply = milestonePortReplySchema.safeParse(data);
      if (!reply.success) reject(new Error("Invalid Local Host milestone reply."));
      else resolve(reply.data.type === "page" ? reply.data.page : null);
    };
    signal.addEventListener("abort", aborted, { once: true });
    port.once("message", message);
    port.once("close", closed);
    try {
      port.postMessage("next");
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}
