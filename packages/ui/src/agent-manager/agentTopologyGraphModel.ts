// Pure SVG topology layout model for Agent Manager & Rooms (Wave 11D #16).
import type { AgentManagerEntry, AgentManagerGroup, AgentManagerStatus } from "@/agent-manager/agentManagerModel.js";

export type TopologyNodeTone = "running" | "attention" | "error" | "idle";

export interface AgentTopologyHubNode {
  id: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  runCount: number;
}

export interface AgentTopologyRunNode {
  key: string;
  hubId: string;
  title: string;
  subtitle: string;
  status: AgentManagerStatus;
  tone: TopologyNodeTone;
  x: number;
  y: number;
  width: number;
  height: number;
  entry: AgentManagerEntry;
}

export interface AgentTopologyEdge {
  id: string;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  tone: TopologyNodeTone;
}

export interface AgentTopologyGraphLayout {
  width: number;
  height: number;
  hubs: AgentTopologyHubNode[];
  runs: AgentTopologyRunNode[];
  edges: AgentTopologyEdge[];
}

export function resolveTopologyTone(status: AgentManagerStatus): TopologyNodeTone {
  switch (status) {
    case "running":
      return "running";
    case "approval":
    case "question":
      return "attention";
    case "failed":
      return "error";
    default:
      return "idle";
  }
}

const HUB_X = 24;
const HUB_WIDTH = 188;
const HUB_HEIGHT = 44;
const RUN_X = 296;
const RUN_WIDTH = 280;
const RUN_HEIGHT = 50;
const ROW_GAP = 14;
const GROUP_GAP = 24;
const PAD_Y = 20;

export function buildAgentTopologyGraph(
  groups: readonly AgentManagerGroup[],
): AgentTopologyGraphLayout {
  const hubs: AgentTopologyHubNode[] = [];
  const runs: AgentTopologyRunNode[] = [];
  const edges: AgentTopologyEdge[] = [];

  let cursorY = PAD_Y;

  for (const group of groups) {
    if (group.entries.length === 0) continue;
    const startY = cursorY;
    const hubId = `hub:${group.key}`;

    for (const entry of group.entries) {
      const tone = resolveTopologyTone(entry.status);
      const runY = cursorY;
      const subagentBadge =
        entry.subagentsRunning > 0
          ? `${entry.subagentsRunning} subagent${entry.subagentsRunning === 1 ? "" : "s"}`
          : null;
      const subtitle =
        subagentBadge ?? entry.currentStep ?? entry.currentTool ?? entry.modelLabel ?? entry.status;
      runs.push({
        key: entry.key,
        hubId,
        title: entry.title || "Untitled task",
        subtitle,
        status: entry.status,
        tone,
        x: RUN_X,
        y: runY,
        width: RUN_WIDTH,
        height: RUN_HEIGHT,
        entry,
      });
      cursorY += RUN_HEIGHT + ROW_GAP;
    }

    const endY = cursorY - ROW_GAP;
    const hubY = Math.round(startY + (endY - startY - HUB_HEIGHT) / 2);

    hubs.push({
      id: hubId,
      label: group.label,
      x: HUB_X,
      y: Math.max(PAD_Y, hubY),
      width: HUB_WIDTH,
      height: HUB_HEIGHT,
      runCount: group.entries.length,
    });

    const fromX = HUB_X + HUB_WIDTH;
    const fromY = Math.max(PAD_Y, hubY) + HUB_HEIGHT / 2;

    for (const run of runs) {
      if (run.hubId !== hubId) continue;
      edges.push({
        id: `${hubId}->${run.key}`,
        fromX,
        fromY,
        toX: run.x,
        toY: run.y + run.height / 2,
        tone: run.tone,
      });
    }

    cursorY += GROUP_GAP;
  }

  return {
    width: RUN_X + RUN_WIDTH + 24,
    height: Math.max(160, cursorY + PAD_Y),
    hubs,
    runs,
    edges,
  };
}
