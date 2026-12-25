// Opens the side-pane terminal tab of an agent launch (specs/agent-launchers.md). The Local Host
// prepared the program and holds it under the launch id; this component only routes the request.
import { useEffect, useRef } from "react";
import { addAgentLaunchTerminalListener, type AgentLaunchTerminalRequest } from "@/agent-launchers/agentLaunchRequests.js";

export function AgentLaunchTerminalHost({
  onOpenTerminal,
}: {
  onOpenTerminal: (request: AgentLaunchTerminalRequest) => void;
}) {
  const latest = useRef(onOpenTerminal);
  latest.current = onOpenTerminal;
  useEffect(() => addAgentLaunchTerminalListener((request) => latest.current(request)), []);
  return null;
}
