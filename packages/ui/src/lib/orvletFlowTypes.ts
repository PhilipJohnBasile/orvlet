// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Types, Bezier path math, and context for Orvlet's GPU-composited workflow canvas.
import * as React from "react";

export enum Position {
  Left = "left",
  Top = "top",
  Right = "right",
  Bottom = "bottom",
}

export interface XYPosition {
  x: number;
  y: number;
}

export interface Node<T extends Record<string, unknown> = Record<string, unknown>> {
  id: string;
  type?: string;
  position: XYPosition;
  data: T;
  selected?: boolean;
  draggable?: boolean;
  style?: React.CSSProperties;
  className?: string;
  width?: number;
  height?: number;
}

export interface Edge<T extends Record<string, unknown> = Record<string, unknown>> {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string | null;
  targetHandle?: string | null;
  type?: string;
  label?: React.ReactNode;
  animated?: boolean;
  selected?: boolean;
  data?: T;
  style?: React.CSSProperties;
  className?: string;
}

export interface Connection {
  source: string;
  target: string;
  sourceHandle?: string | null;
  targetHandle?: string | null;
}

export type NodeChange<TNode extends Node = Node> =
  | { type: "position"; id: string; position?: XYPosition; dragging?: boolean }
  | { type: "select"; id: string; selected: boolean }
  | { type: "remove"; id: string }
  | { type: "dimensions"; id: string; dimensions?: { width: number; height: number } }
  | { type: "add"; item: TNode };

export type EdgeChange<TEdge extends Edge = Edge> =
  | { type: "select"; id: string; selected: boolean }
  | { type: "remove"; id: string }
  | { type: "add"; item: TEdge };

export interface NodeProps<TNode extends Node = Node> {
  id: string;
  data: TNode["data"];
  selected?: boolean;
  type?: string;
}

export interface EdgeProps {
  id: string;
  source: string;
  target: string;
  sourceX: number;
  sourceY: number;
  targetX: number;
  targetY: number;
  sourcePosition: Position;
  targetPosition: Position;
  style?: React.CSSProperties;
  markerEnd?: string;
  selected?: boolean;
  label?: React.ReactNode;
}

export interface HandleBound {
  id?: string | null;
  position: Position;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface InternalNode<TNode extends Node = Node> extends Node<TNode["data"]> {
  internals: {
    positionAbsolute: XYPosition;
    handleBounds?: { source?: HandleBound[]; target?: HandleBound[] };
  };
}

export interface ConnectionLineComponentProps {
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  fromPosition?: Position;
  toPosition?: Position;
}

export type ConnectionLineComponent = React.FC<ConnectionLineComponentProps>;

export interface ReactFlowProps<TNode extends Node = Node, TEdge extends Edge = Edge> {
  nodes?: TNode[];
  edges?: TEdge[];
  nodeTypes?: Record<string, React.ComponentType<NodeProps<any>>>;
  edgeTypes?: Record<string, React.ComponentType<EdgeProps>>;
  onNodesChange?: (changes: NodeChange<TNode>[]) => void;
  onEdgesChange?: (changes: EdgeChange<TEdge>[]) => void;
  onConnect?: (connection: Connection) => void;
  onNodeClick?: (event: React.MouseEvent, node: TNode) => void;
  onEdgeClick?: (event: React.MouseEvent, edge: TEdge) => void;
  onPaneClick?: (event: React.MouseEvent) => void;
  connectionLineComponent?: ConnectionLineComponent;
  deleteKeyCode?: string | string[] | null;
  fitView?: boolean;
  panOnDrag?: boolean;
  panOnScroll?: boolean;
  selectionOnDrag?: boolean;
  zoomOnDoubleClick?: boolean;
  className?: string;
  style?: React.CSSProperties;
  children?: React.ReactNode;
  [key: string]: unknown;
}

export interface FlowContextValue {
  internalNodes: Map<string, InternalNode>;
  zoom: number;
  setZoom: React.Dispatch<React.SetStateAction<number>>;
  pan: XYPosition;
  setPan: React.Dispatch<React.SetStateAction<XYPosition>>;
  fitViewNow: () => void;
  startConnect: (sourceId: string) => void;
  completeConnect: (targetId: string) => void;
}

export const FlowContext = React.createContext<FlowContextValue | null>(null);
export const CurrentNodeIdContext = React.createContext<string | null>(null);

export function useInternalNode(id: string): InternalNode | undefined {
  return React.useContext(FlowContext)?.internalNodes.get(id);
}

export function getSimpleBezierPath(p: { sourceX: number; sourceY: number; targetX: number; targetY: number; sourcePosition?: Position; targetPosition?: Position }): [string, number, number] {
  const midX = (p.sourceX + p.targetX) / 2;
  const midY = (p.sourceY + p.targetY) / 2;
  return [`M ${p.sourceX},${p.sourceY} C ${midX},${p.sourceY} ${midX},${p.targetY} ${p.targetX},${p.targetY}`, midX, midY];
}

export function getBezierPath(p: { sourceX: number; sourceY: number; targetX: number; targetY: number; sourcePosition?: Position; targetPosition?: Position; curvature?: number }): [string, number, number] {
  const dx = Math.max(40, Math.abs(p.targetX - p.sourceX) * (p.curvature ?? 0.35));
  const c1x = p.sourcePosition === Position.Left ? p.sourceX - dx : p.sourceX + dx;
  const c2x = p.targetPosition === Position.Right ? p.targetX + dx : p.targetX - dx;
  return [`M ${p.sourceX},${p.sourceY} C ${c1x},${p.sourceY} ${c2x},${p.targetY} ${p.targetX},${p.targetY}`, (p.sourceX + p.targetX) / 2, (p.sourceY + p.targetY) / 2];
}
