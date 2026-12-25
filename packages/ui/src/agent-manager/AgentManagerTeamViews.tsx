// Goal tree and topology views of the team board (specs/agent-teams.md, "Goal tree" and
// "Topology"). They render what `teamGraphModel.ts` derives from the Host's board snapshot.
import type { TeamBoardSnapshot } from "@orvlet/shared/team-board";
import { teamGoalTree, teamTopology, type TeamGoalNode, type TeamTopologyNode } from "@/agent-manager/teamGraphModel.js";
import { TEAM_BOARD_COLUMNS } from "@/agent-manager/teamBoardModel.js";

const STATUS_LABEL = new Map(TEAM_BOARD_COLUMNS.map((column) => [column.status, column.label]));

function GoalItem({ node }: { node: TeamGoalNode }) {
  const status = STATUS_LABEL.get(node.card.status) ?? node.card.status;
  const assignee = node.card.assignee ? ` · ${node.card.assignee}` : "";
  return (
    <li role="treeitem" aria-level={node.depth + 1} aria-expanded={node.children.length > 0 ? true : undefined} data-testid="team-goal-node">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 py-0.5">
        <span className="text-ui-base font-medium text-foreground">{node.card.title}</span>
        <span className="text-ui-sm text-foreground-subtle">
          {status}
          {assignee}
        </span>
        {node.after.length > 0 ? (
          <span className="text-ui-sm text-foreground-subtlest">
            {node.waitingOn.length > 0 ? `Waiting on ${node.waitingOn.join(", ")}` : `After ${node.after.join(", ")}`}
          </span>
        ) : null}
      </div>
      {node.children.length > 0 ? (
        <ul role="group" className="ml-3 border-l border-border pl-3">
          {node.children.map((child) => (
            <GoalItem key={child.card.id} node={child} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

export function TeamGoalTree({ board }: { board: TeamBoardSnapshot | null }) {
  const roots = teamGoalTree(board);
  if (roots.length === 0) {
    return (
      <div className="flex flex-col items-start gap-1 px-2 py-6" data-testid="team-goal-tree-empty">
        <p className="text-ui-base font-medium text-foreground">No goal tree yet</p>
        <p className="text-ui-sm text-foreground-subtle">Cards and their dependencies appear here once the team starts work.</p>
      </div>
    );
  }
  return (
    <ul role="tree" aria-label="Goal tree" className="px-2" data-testid="team-goal-tree">
      {roots.map((node) => (
        <GoalItem key={node.card.id} node={node} />
      ))}
    </ul>
  );
}

function nodeLabel(node: TeamTopologyNode): string {
  if (node.kind === "agent") return node.claims > 0 ? `${node.label} (${node.claims} ${node.claims === 1 ? "claim" : "claims"})` : node.label;
  return node.label;
}

export function TeamTopologyGraph({ board }: { board: TeamBoardSnapshot | null }) {
  const graph = teamTopology(board);
  if (graph.nodes.length === 0 || (graph.nodes.length === 1 && graph.edges.length === 0)) {
    return (
      <div className="flex flex-col items-start gap-1 px-2 py-6" data-testid="team-topology-empty">
        <p className="text-ui-base font-medium text-foreground">No teammates yet</p>
        <p className="text-ui-sm text-foreground-subtle">Agents, channels and their handoffs appear here once a team starts work.</p>
      </div>
    );
  }
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const description = graph.edges
    .map((edge) => {
      const from = byId.get(edge.from)?.label ?? edge.from;
      const to = byId.get(edge.to)?.label ?? edge.to;
      const verb = edge.kind === "publishes" ? "publishes to" : edge.kind === "subscribes" ? "is read by" : "handed off to";
      return `${from} ${verb} ${to}${edge.count > 1 ? ` (${edge.count} times)` : ""}`;
    })
    .join(". ");
  return (
    <figure className="px-2" data-testid="team-topology">
      <svg
        role="img"
        aria-label={`Team topology: ${graph.nodes.length} nodes. ${description}`}
        viewBox={`0 0 ${graph.width} ${graph.height}`}
        className="h-auto w-full max-w-[40rem] text-foreground-subtle"
      >
        <defs>
          <marker id="team-topology-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" fill="var(--color-foreground-subtle, gray)" />
          </marker>
        </defs>
        {graph.edges.map((edge) => {
          const from = byId.get(edge.from);
          const to = byId.get(edge.to);
          if (!from || !to) return null;
          const dashed = edge.kind === "subscribes" ? "4 3" : undefined;
          const bend = edge.kind === "handoff" ? -40 : 0;
          const mx = (from.x + to.x) / 2 + bend;
          const my = (from.y + to.y) / 2;
          return (
            <path
              key={`${edge.kind}-${edge.from}-${edge.to}`}
              d={`M ${from.x} ${from.y} Q ${mx} ${my} ${to.x} ${to.y}`}
              fill="none"
              stroke="currentColor"
              strokeWidth={Math.min(1 + edge.count * 0.5, 4)}
              strokeDasharray={dashed}
              markerEnd="url(#team-topology-arrow)"
              data-edge-kind={edge.kind}
            />
          );
        })}
        {graph.nodes.map((node) => (
          <g key={node.id} data-node-kind={node.kind} className="text-foreground">
            {node.kind === "agent" ? (
              <circle cx={node.x} cy={node.y} r={9} fill="var(--color-background, white)" stroke="currentColor" strokeWidth={1.5} />
            ) : (
              <rect x={node.x - 9} y={node.y - 9} width={18} height={18} rx={3} fill="var(--color-background, white)" stroke="currentColor" strokeWidth={1.5} />
            )}
            <text
              x={node.kind === "agent" ? node.x - 14 : node.x + 14}
              y={node.y + 4}
              textAnchor={node.kind === "agent" ? "end" : "start"}
              className="fill-current text-ui-sm"
            >
              {nodeLabel(node)}
            </text>
          </g>
        ))}
      </svg>
      <figcaption className="text-ui-sm text-foreground-subtlest">
        Circles are teammates, squares are channels and mailboxes. Solid arrows publish or hand off; dashed arrows are subscriptions.
      </figcaption>
    </figure>
  );
}
