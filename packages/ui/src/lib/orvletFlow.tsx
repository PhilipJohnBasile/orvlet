// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// First-party zero-dependency GPU-composited workflow canvas (replaces @xyflow/react + d3-zoom/drag).
import * as React from "react";
import {
  CurrentNodeIdContext,
  FlowContext,
  Position,
  getBezierPath,
  getSimpleBezierPath,
  useInternalNode,
  type Connection,
  type ConnectionLineComponent,
  type ConnectionLineComponentProps,
  type Edge,
  type EdgeChange,
  type EdgeProps,
  type FlowContextValue,
  type HandleBound,
  type InternalNode,
  type Node,
  type NodeChange,
  type NodeProps,
  type ReactFlowProps,
  type XYPosition,
} from "./orvletFlowTypes.js";

export {
  Position,
  getBezierPath,
  getSimpleBezierPath,
  useInternalNode,
  type Connection,
  type ConnectionLineComponent,
  type ConnectionLineComponentProps,
  type Edge,
  type EdgeChange,
  type EdgeProps,
  type HandleBound,
  type InternalNode,
  type Node,
  type NodeChange,
  type NodeProps,
  type ReactFlowProps,
  type XYPosition,
};

export function BaseEdge({ id, path, style, className, markerEnd }: { id?: string; path: string; style?: React.CSSProperties; className?: string; markerEnd?: string }) {
  return <path id={id} d={path} fill="none" stroke="var(--color-border, currentColor)" strokeWidth={1.5} className={className} style={style} markerEnd={markerEnd} />;
}

export function Handle({ type, position, className }: { type: "source" | "target"; position: Position; id?: string; className?: string }) {
  const ctx = React.useContext(FlowContext);
  const nodeId = React.useContext(CurrentNodeIdContext);
  const posStyle: React.CSSProperties =
    position === Position.Left
      ? { left: -5, top: "50%", transform: "translateY(-50%)" }
      : position === Position.Right
        ? { right: -5, top: "50%", transform: "translateY(-50%)" }
        : position === Position.Top
          ? { top: -5, left: "50%", transform: "translateX(-50%)" }
          : { bottom: -5, left: "50%", transform: "translateX(-50%)" };
  return (
    <span
      data-handle-type={type}
      data-handle-position={position}
      className={className}
      style={{ position: "absolute", width: 10, height: 10, borderRadius: "9999px", border: "1.5px solid var(--color-ring, currentColor)", background: "var(--color-background, #fff)", cursor: "crosshair", zIndex: 4, ...posStyle }}
      onMouseDown={(e) => { if (type === "source" && nodeId && ctx) { e.stopPropagation(); ctx.startConnect(nodeId); } }}
      onMouseUp={(e) => { if (type === "target" && nodeId && ctx) { e.stopPropagation(); ctx.completeConnect(nodeId); } }}
    />
  );
}

export function Background({ bgColor }: { bgColor?: string; gap?: number; size?: number; color?: string }) {
  return (
    <div
      aria-hidden="true"
      style={{ position: "absolute", inset: 0, backgroundColor: bgColor, backgroundImage: "radial-gradient(color-mix(in srgb, currentColor 14%, transparent) 1px, transparent 1px)", backgroundSize: "18px 18px", pointerEvents: "none" }}
    />
  );
}

export function Panel({
  position = "top-left",
  className,
  children,
  ...rest
}: React.ComponentProps<"div"> & { position?: "top-left" | "top-center" | "top-right" | "bottom-left" | "bottom-center" | "bottom-right" }) {
  const pos: React.CSSProperties = { position: "absolute", zIndex: 10 };
  if (position.startsWith("top")) pos.top = 0; else pos.bottom = 0;
  if (position.endsWith("left")) pos.left = 0; else if (position.endsWith("right")) pos.right = 0; else { pos.left = "50%"; pos.transform = "translateX(-50%)"; }
  return <div className={className} style={pos} {...rest}>{children}</div>;
}

export function Controls({ className, ...rest }: React.ComponentProps<"div">) {
  const ctx = React.useContext(FlowContext);
  return (
    <div className={className} style={{ position: "absolute", left: 12, bottom: 12, zIndex: 10, display: "flex", flexDirection: "column" }} {...rest}>
      <button type="button" aria-label="Zoom in" onClick={() => ctx?.setZoom((z) => Math.min(2, Number((z + 0.15).toFixed(2))))}>+</button>
      <button type="button" aria-label="Zoom out" onClick={() => ctx?.setZoom((z) => Math.max(0.35, Number((z - 0.15).toFixed(2))))}>-</button>
      <button type="button" aria-label="Fit view" onClick={() => ctx?.fitViewNow()}>[]</button>
    </div>
  );
}

export function NodeToolbar({ className, position = Position.Bottom, children, ...rest }: React.ComponentProps<"div"> & { position?: Position; isVisible?: boolean }) {
  return <div data-toolbar-position={position} className={className} {...rest}>{children}</div>;
}

const DEFAULT_NODE_W = 224;
const DEFAULT_NODE_H = 112;

export function ReactFlow<TNode extends Node = Node, TEdge extends Edge = Edge>({
  nodes = [],
  edges = [],
  nodeTypes,
  edgeTypes,
  onNodesChange,
  onEdgesChange,
  onConnect,
  onNodeClick,
  onEdgeClick,
  onPaneClick,
  className,
  style,
  children,
}: ReactFlowProps<TNode, TEdge>) {
  const [zoom, setZoom] = React.useState(1);
  const [pan, setPan] = React.useState<XYPosition>({ x: 24, y: 24 });
  const connectingFromRef = React.useRef<string | null>(null);
  const draggingRef = React.useRef<{ id: string; startX: number; startY: number; origX: number; origY: number } | null>(null);

  const internalNodes = React.useMemo(() => {
    const map = new Map<string, InternalNode>();
    for (const node of nodes) {
      const w = node.width ?? DEFAULT_NODE_W;
      const h = node.height ?? DEFAULT_NODE_H;
      map.set(node.id, {
        ...node,
        internals: {
          positionAbsolute: node.position,
          handleBounds: {
            target: [{ position: Position.Left, x: 0, y: h / 2 - 5, width: 10, height: 10 }],
            source: [{ position: Position.Right, x: w - 10, y: h / 2 - 5, width: 10, height: 10 }],
          },
        },
      });
    }
    return map;
  }, [nodes]);

  const fitViewNow = React.useCallback(() => { setZoom(1); setPan({ x: 24, y: 24 }); }, []);
  const ctx = React.useMemo<FlowContextValue>(
    () => ({
      internalNodes, zoom, setZoom, pan, setPan, fitViewNow,
      startConnect: (sourceId) => { connectingFromRef.current = sourceId; },
      completeConnect: (targetId) => {
        const source = connectingFromRef.current;
        connectingFromRef.current = null;
        if (source && source !== targetId) onConnect?.({ source, target: targetId });
      },
    }),
    [internalNodes, zoom, pan, fitViewNow, onConnect],
  );

  return (
    <FlowContext.Provider value={ctx}>
      <div
        className={className}
        style={{ position: "relative", width: "100%", height: "100%", overflow: "hidden", contain: "layout style paint", ...style }}
        onClick={(e) => { if (e.target === e.currentTarget) onPaneClick?.(e); }}
        onWheel={(e) => {
          if (e.ctrlKey || e.metaKey) {
            e.preventDefault();
            setZoom((z) => Math.max(0.35, Math.min(2, Number((z - e.deltaY * 0.002).toFixed(3)))));
          } else {
            setPan((p) => ({ x: p.x - e.deltaX, y: p.y - e.deltaY }));
          }
        }}
        onMouseMove={(e) => {
          const drag = draggingRef.current;
          if (!drag || !onNodesChange) return;
          onNodesChange([{ type: "position", id: drag.id, position: { x: Math.round(drag.origX + (e.clientX - drag.startX) / zoom), y: Math.round(drag.origY + (e.clientY - drag.startY) / zoom) }, dragging: true }]);
        }}
        onMouseUp={() => { draggingRef.current = null; connectingFromRef.current = null; }}
        onKeyDown={(e) => {
          if (e.key !== "Backspace" && e.key !== "Delete") return;
          const rn = nodes.filter((n) => n.selected).map((n) => ({ type: "remove" as const, id: n.id }));
          const re = edges.filter((ed) => ed.selected).map((ed) => ({ type: "remove" as const, id: ed.id }));
          if (rn.length > 0) onNodesChange?.(rn);
          if (re.length > 0) onEdgesChange?.(re);
        }}
        tabIndex={0}
      >
        {children}
        <div style={{ position: "absolute", inset: 0, transformOrigin: "0 0", transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`, willChange: "transform" }}>
          <svg style={{ position: "absolute", inset: 0, width: "100%", height: "100%", overflow: "visible", pointerEvents: "none" }}>
            {edges.map((edge) => {
              const src = internalNodes.get(edge.source);
              const tgt = internalNodes.get(edge.target);
              if (!src || !tgt) return null;
              const sx = src.position.x + (src.width ?? DEFAULT_NODE_W);
              const sy = src.position.y + (src.height ?? DEFAULT_NODE_H) / 2;
              const tx = tgt.position.x;
              const ty = tgt.position.y + (tgt.height ?? DEFAULT_NODE_H) / 2;
              const CustomEdge = edge.type && edgeTypes ? edgeTypes[edge.type] : undefined;
              const [path, midX, midY] = getBezierPath({ sourceX: sx, sourceY: sy, targetX: tx, targetY: ty, sourcePosition: Position.Right, targetPosition: Position.Left });
              return (
                <g key={edge.id} style={{ pointerEvents: "stroke", cursor: "pointer" }} onClick={(e) => { e.stopPropagation(); onEdgeClick?.(e, edge); }}>
                  {CustomEdge ? <CustomEdge id={edge.id} source={edge.source} target={edge.target} sourceX={sx} sourceY={sy} targetX={tx} targetY={ty} sourcePosition={Position.Right} targetPosition={Position.Left} style={edge.style} selected={edge.selected} label={edge.label} /> : <BaseEdge id={edge.id} path={path} style={edge.style} />}
                  {typeof edge.label === "string" && edge.label.length > 0 && <text x={midX} y={midY - 6} textAnchor="middle" fontSize={11} fill="currentColor">{edge.label}</text>}
                </g>
              );
            })}
          </svg>
          {nodes.map((node) => {
            const NodeComponent = node.type && nodeTypes ? nodeTypes[node.type] : undefined;
            return (
              <CurrentNodeIdContext.Provider key={node.id} value={node.id}>
                <div
                  data-node-id={node.id}
                  style={{ position: "absolute", left: 0, top: 0, transform: `translate3d(${node.position.x}px, ${node.position.y}px, 0)`, cursor: "grab", ...node.style }}
                  onMouseDown={(e) => { draggingRef.current = { id: node.id, startX: e.clientX, startY: e.clientY, origX: node.position.x, origY: node.position.y }; }}
                  onClick={(e) => { e.stopPropagation(); onNodeClick?.(e, node); }}
                >
                  {NodeComponent ? <NodeComponent id={node.id} data={node.data} selected={node.selected} type={node.type} /> : <div className="rounded-md border bg-card px-3 py-2 text-ui-sm">{String(node.data.label ?? node.id)}</div>}
                </div>
              </CurrentNodeIdContext.Provider>
            );
          })}
        </div>
      </div>
    </FlowContext.Provider>
  );
}
