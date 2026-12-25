// The window's side of "Use Orvlet from other apps" (specs/mcp-server-mode.md, "Ownership"). While
// Main runs the bridge, it answers Main's requests from what this window holds: its projects, the
// Agent Manager model, a task's conversation through a conversation lease, and the provider
// settings. It starts a task (only after Main's confirmation) with the same createSession command
// the app sends, through the workspace's own connection. Mounted once per main window; renders
// nothing visible.
import { useEffect, useMemo, useRef, useState } from "react";
import { mcpBridgeError, type McpBridgeWindowRequest } from "@orvlet/shared";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { ActiveMcpBridge, type Respond } from "@/mcp-bridge/ActiveMcpBridge.js";
import { isShortcutWindowRequest } from "@/mcp-bridge/mcpBridgeProjection.js";
import { resetIdeContexts } from "@/mcp-bridge/ideContextStore.js";
import { resetVerbatimMessages } from "@/mcp-bridge/verbatimMessagesStore.js";

export { isShortcutWindowRequest } from "./mcpBridgeProjection.js";

export function McpBridgeHost() {
  const platform = useOptionalPlatform();
  const [active, setActive] = useState(false);
  const [requests, setRequests] = useState<McpBridgeWindowRequest[]>([]);
  const activeRef = useRef(active);
  activeRef.current = active;

  useEffect(() => {
    if (!platform?.getMcpBridgeState || !platform.onMcpBridgeRequest) return;
    let disposed = false;
    void platform
      .getMcpBridgeState()
      .then((state) => {
        if (!disposed) setActive(state.status === "listening");
      })
      .catch((error: unknown) => logger.warn("[mcp-bridge] state read failed", error));
    const disposers = [
      platform.onMcpBridgeStateChanged?.((state) => setActive(state.status === "listening")),
      platform.onMcpBridgeRequest((request) => {
        if (!activeRef.current && !isShortcutWindowRequest(request)) {
          platform.respondMcpBridgeRequest?.({
            requestId: request.requestId,
            ok: false,
            error: mcpBridgeError("unavailable", "Use Orvlet from other apps is off."),
          });
          return;
        }
        setRequests((current) => [...current, request]);
      }),
    ];
    platform.reportMcpBridgeHostReady?.();
    return () => {
      disposed = true;
      for (const dispose of disposers) dispose?.();
    };
  }, [platform]);

  const onDone = useMemo(
    () => (request: McpBridgeWindowRequest, outcome: Parameters<Respond>[0]) => {
      platform?.respondMcpBridgeRequest?.({ requestId: request.requestId, ...outcome });
      setRequests((current) => current.filter((item) => item.requestId !== request.requestId));
    },
    [platform],
  );

  useEffect(() => {
    // Turning the bridge off fails its own pending requests; Shortcuts requests continue. IDE context
    // received through the bridge is forgotten (specs/ide-companion.md).
    if (!active) {
      setRequests((current) => current.filter(isShortcutWindowRequest));
      resetIdeContexts();
      resetVerbatimMessages();
    }
  }, [active]);

  const visibleRequests = active ? requests : requests.filter(isShortcutWindowRequest);
  if (!active && visibleRequests.length === 0) return null;
  return <ActiveMcpBridge requests={visibleRequests} onDone={onDone} bridgeActive={active} />;
}
