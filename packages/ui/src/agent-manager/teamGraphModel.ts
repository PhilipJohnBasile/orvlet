// Goal tree and team topology of a project's team board (specs/agent-teams.md, "Goal tree" and
// "Topology"). Pure: both are derived from the Host's board snapshot, which is the fold of the
// project's board log; nothing here keeps state.
import type { TeamBoardSnapshot, TeamCard } from "@orvlet/shared/team-board";

export interface TeamGoalNode {
  card: TeamCard;
  depth: number;
  children: TeamGoalNode[];
  /** Titles of the cards this one waits for that are not done yet. */
  waitingOn: string[];
  /** Titles of every card this one depends on. */
  after: string[];
}

/** Cards nested by `parentId`; a card whose parent is unknown is a root. Siblings oldest first. */
export function teamGoalTree(board: TeamBoardSnapshot | null): TeamGoalNode[] {
  const cards = [...(board?.cards ?? [])].sort((left, right) => left.createdAt - right.createdAt);
  const byId = new Map(cards.map((card) => [card.id, card]));
  const childrenOf = new Map<string, TeamCard[]>();
  const roots: TeamCard[] = [];
  for (const card of cards) {
    if (card.parentId && byId.has(card.parentId)) {
      childrenOf.set(card.parentId, [...(childrenOf.get(card.parentId) ?? []), card]);
    } else {
      roots.push(card);
    }
  }
  const build = (card: TeamCard, depth: number, seen: Set<string>): TeamGoalNode => {
    const next = new Set(seen).add(card.id);
    const dependencies = card.dependsOn.map((id) => byId.get(id)).filter((entry): entry is TeamCard => entry !== undefined);
    return {
      card,
      depth,
      // The fold only accepts parents that already exist, so there is no cycle; `seen` guards anyway.
      children: (childrenOf.get(card.id) ?? []).filter((child) => !next.has(child.id)).map((child) => build(child, depth + 1, next)),
      after: dependencies.map((dependency) => dependency.title),
      waitingOn: dependencies.filter((dependency) => dependency.status !== "done").map((dependency) => dependency.title),
    };
  };
  return roots.map((card) => build(card, 0, new Set()));
}

export type TeamTopologyNodeKind = "agent" | "channel" | "mailbox";

export interface TeamTopologyNode {
  id: string;
  kind: TeamTopologyNodeKind;
  label: string;
  /** Cards assigned to this teammate that are not done (its claims). */
  claims: number;
  x: number;
  y: number;
}

export type TeamTopologyEdgeKind = "publishes" | "subscribes" | "handoff";

export interface TeamTopologyEdge {
  from: string;
  to: string;
  kind: TeamTopologyEdgeKind;
  count: number;
}

export interface TeamTopology {
  nodes: TeamTopologyNode[];
  edges: TeamTopologyEdge[];
  width: number;
  height: number;
}

const WIDTH = 520;
const HEIGHT = 320;

/**
 * Teammates and channels as nodes; publish, subscribe and hand-off relations as edges. Teammates
 * sit on the left arc and channels on the right, in name order, so the layout is stable.
 */
export function teamTopology(board: TeamBoardSnapshot | null): TeamTopology {
  const agents = new Set<string>();
  for (const teammate of board?.teammates ?? []) agents.add(teammate.name);
  for (const card of board?.cards ?? []) {
    if (card.assignee) agents.add(card.assignee);
    for (const handoff of card.handoffs) {
      agents.add(handoff.from);
      agents.add(handoff.to);
    }
  }
  const channels = board?.channels ?? [];
  for (const channel of channels) {
    for (const name of [...channel.publishers, ...channel.subscribers]) agents.add(name);
  }
  const claims = new Map<string, number>();
  for (const card of board?.cards ?? []) {
    if (card.assignee && card.status !== "done") claims.set(card.assignee, (claims.get(card.assignee) ?? 0) + 1);
  }
  const agentNames = [...agents].sort();
  const place = (index: number, total: number, side: "left" | "right") => {
    const t = total <= 1 ? 0.5 : index / (total - 1);
    const y = 40 + t * (HEIGHT - 80);
    const bulge = Math.sin(Math.PI * t) * 40;
    return { x: side === "left" ? 110 - bulge : WIDTH - 110 + bulge, y };
  };
  const nodes: TeamTopologyNode[] = [
    ...agentNames.map((name, index) => ({
      id: `agent:${name}`,
      kind: "agent" as const,
      label: name,
      claims: claims.get(name) ?? 0,
      ...place(index, agentNames.length, "left"),
    })),
    ...channels.map((channel, index) => ({
      id: `channel:${channel.channel}`,
      kind: channel.channel.startsWith("@") ? ("mailbox" as const) : ("channel" as const),
      label: channel.channel,
      claims: 0,
      ...place(index, channels.length, "right"),
    })),
  ];
  const edges = new Map<string, TeamTopologyEdge>();
  const addEdge = (from: string, to: string, kind: TeamTopologyEdgeKind) => {
    const key = `${kind}\u0000${from}\u0000${to}`;
    const existing = edges.get(key);
    if (existing) existing.count += 1;
    else edges.set(key, { from, to, kind, count: 1 });
  };
  for (const channel of channels) {
    for (const name of channel.publishers) addEdge(`agent:${name}`, `channel:${channel.channel}`, "publishes");
    for (const name of channel.subscribers) addEdge(`channel:${channel.channel}`, `agent:${name}`, "subscribes");
  }
  for (const card of board?.cards ?? []) {
    for (const handoff of card.handoffs) addEdge(`agent:${handoff.from}`, `agent:${handoff.to}`, "handoff");
  }
  return { nodes, edges: [...edges.values()], width: WIDTH, height: HEIGHT };
}
