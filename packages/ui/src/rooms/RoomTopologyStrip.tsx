// Compact participant and turn-handoff topology strip for Rooms (Wave 11D #16).
import { memo, useMemo } from "react";
import type { RoomSnapshot } from "@orvlet/shared/model-rooms";
import { roomColor } from "@/rooms/roomsModel.js";

export interface RoomTopologyStripProps {
  room: RoomSnapshot;
}

interface ParticipantNode {
  id: string;
  name: string;
  role: string;
  color: string;
  turns: number;
  x: number;
  y: number;
}

function RoomTopologyStripImpl({ room }: RoomTopologyStripProps) {
  const { nodes, edges, width, height } = useMemo(() => {
    const participants = room.config.participants;
    const count = participants.length;
    const svgWidth = Math.max(360, count * 150);
    const svgHeight = 96;
    const step = count > 1 ? (svgWidth - 140) / (count - 1) : 0;

    const turnCounts = new Map<string, number>();
    const speakerParticipantId = (msg: RoomSnapshot["messages"][number]): string | null =>
      msg.speaker?.kind === "model" ? msg.speaker.participantId : null;

    for (const msg of room.messages) {
      const speakerId = speakerParticipantId(msg);
      if (speakerId) {
        turnCounts.set(speakerId, (turnCounts.get(speakerId) ?? 0) + 1);
      }
    }

    const builtNodes: ParticipantNode[] = participants.map((participant, index) => ({
      id: participant.id,
      name: participant.name,
      role: participant.role,
      color: roomColor(participant.colorIndex),
      turns: turnCounts.get(participant.id) ?? 0,
      x: count === 1 ? svgWidth / 2 : 70 + index * step,
      y: 52,
    }));

    const byId = new Map(builtNodes.map((node) => [node.id, node]));
    const pairCounts = new Map<string, { from: ParticipantNode; to: ParticipantNode; weight: number }>();

    let previousId: string | null = null;
    for (const msg of room.messages) {
      const currentId = speakerParticipantId(msg);
      if (currentId && previousId && currentId !== previousId) {
        const from = byId.get(previousId);
        const to = byId.get(currentId);
        if (from && to) {
          const pairKey = `${from.id}->${to.id}`;
          const existing = pairCounts.get(pairKey);
          if (existing) existing.weight += 1;
          else pairCounts.set(pairKey, { from, to, weight: 1 });
        }
      }
      if (currentId) previousId = currentId;
    }

    return {
      nodes: builtNodes,
      edges: [...pairCounts.values()],
      width: svgWidth,
      height: svgHeight,
    };
  }, [room]);

  if (nodes.length === 0) return null;

  return (
    <div
      data-testid="room-topology-strip"
      className="overflow-x-auto border-b border-border bg-surface/50 px-4 py-2"
    >
      <div className="mb-1 flex items-center justify-between text-ui-xs text-foreground-subtle">
        <span className="font-medium text-foreground">Participant topology</span>
        <span className="tabular-nums">
          {nodes.length} participants · {edges.length} handoff paths
        </span>
      </div>
      <svg
        width={width}
        height={height}
        className="block max-w-full"
        role="img"
        aria-label="Room participant handoff topology"
      >
        {edges.map((edge, idx) => {
          const midX = (edge.from.x + edge.to.x) / 2;
          const arcY = idx % 2 === 0 ? 12 : 84;
          const d = `M ${edge.from.x} ${edge.from.y} Q ${midX} ${arcY} ${edge.to.x} ${edge.to.y}`;
          return (
            <path
              key={`${edge.from.id}-${edge.to.id}`}
              d={d}
              fill="none"
              className="stroke-border-hover"
              strokeWidth={Math.min(3, 1 + edge.weight * 0.4)}
              strokeOpacity={0.8}
            />
          );
        })}
        {nodes.map((node) => (
          <g key={node.id} transform={`translate(${node.x}, ${node.y})`}>
            <circle
              r={15}
              className="fill-card stroke-border-hover"
              strokeWidth={1.5}
            />
            <circle r={4} cx={10} cy={-10} fill={node.color} />
            <text
              textAnchor="middle"
              dominantBaseline="central"
              className="fill-foreground text-ui-sm font-medium"
            >
              {node.turns}
            </text>
            <text
              y={27}
              textAnchor="middle"
              className="fill-foreground-subtle text-ui-sm"
            >
              {node.name.length > 16 ? `${node.name.slice(0, 15)}…` : node.name}
            </text>
          </g>
        ))}
      </svg>
    </div>
  );
}

export const RoomTopologyStrip = memo(RoomTopologyStripImpl);
