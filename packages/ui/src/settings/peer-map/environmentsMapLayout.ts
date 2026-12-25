/**
 * Pure deterministic 3-column layout and viewport transform helpers for the Machine Topology Map
 * (specs/peer-environments.md). Zero React, DOM, or I/O dependencies.
 */
import type { TopologyGraph } from "./environmentsMapLogic.js";

export interface TopologyRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface TopologyEdgeGeometry {
  readonly id: string;
  readonly d: string;
  readonly arrowX: number;
  readonly arrowY: number;
  readonly midX: number;
  readonly midY: number;
}

export interface TopologyLayout {
  readonly nodes: ReadonlyMap<string, TopologyRect>;
  readonly edges: ReadonlyMap<string, TopologyEdgeGeometry>;
  readonly width: number;
  readonly height: number;
}

export interface TopologyViewTransform {
  readonly scale: number;
  readonly x: number;
  readonly y: number;
}

const NODE_WIDTH = 204;
const NODE_HEIGHT = 76;
const COLUMN_GAP = 104;
const ROW_GAP = 22;
const PADDING_X = 28;
const PADDING_Y = 24;

/** Computes deterministic 3-column node positions and smooth cubic Bezier edge paths. */
export function layoutTopologyGraph(graph: TopologyGraph): TopologyLayout {
  const localNodes = graph.nodes.filter((node) => node.kind === "local");
  const directNodes = graph.nodes.filter((node) => node.kind === "environment");
  const transitiveNodes = graph.nodes.filter((node) => node.kind === "transitive");
  const columns = [localNodes, directNodes, transitiveNodes].filter((col) => col.length > 0);
  const maxRows = Math.max(1, ...columns.map((col) => col.length));
  const contentHeight = maxRows * NODE_HEIGHT + Math.max(0, maxRows - 1) * ROW_GAP;
  const height = contentHeight + PADDING_Y * 2;
  const width =
    columns.length * NODE_WIDTH + Math.max(0, columns.length - 1) * COLUMN_GAP + PADDING_X * 2;

  const nodeRects = new Map<string, TopologyRect>();
  columns.forEach((col, colIndex) => {
    const colHeight = col.length * NODE_HEIGHT + Math.max(0, col.length - 1) * ROW_GAP;
    const startY = PADDING_Y + (contentHeight - colHeight) / 2;
    const x = PADDING_X + colIndex * (NODE_WIDTH + COLUMN_GAP);
    col.forEach((node, rowIndex) => {
      nodeRects.set(node.id, {
        x,
        y: startY + rowIndex * (NODE_HEIGHT + ROW_GAP),
        width: NODE_WIDTH,
        height: NODE_HEIGHT,
      });
    });
  });

  const edgeGeometries = new Map<string, TopologyEdgeGeometry>();
  for (const edge of graph.edges) {
    const fromRect = nodeRects.get(edge.from);
    const toRect = nodeRects.get(edge.to);
    if (!fromRect || !toRect) continue;
    const sameColumn = Math.abs(fromRect.x - toRect.x) < 1;
    if (sameColumn) {
      const startX = fromRect.x + fromRect.width;
      const startY = fromRect.y + fromRect.height / 2;
      const endX = toRect.x + toRect.width;
      const endY = toRect.y + toRect.height / 2;
      const arcX = startX + 46;
      edgeGeometries.set(edge.id, {
        id: edge.id,
        d: `M ${startX} ${startY} C ${arcX} ${startY}, ${arcX} ${endY}, ${endX} ${endY}`,
        arrowX: endX,
        arrowY: endY,
        midX: arcX - 8,
        midY: (startY + endY) / 2,
      });
      continue;
    }
    const startX = fromRect.x + fromRect.width;
    const startY = fromRect.y + fromRect.height / 2;
    const endX = toRect.x;
    const endY = toRect.y + toRect.height / 2;
    const dx = Math.max(36, (endX - startX) * 0.48);
    edgeGeometries.set(edge.id, {
      id: edge.id,
      d: `M ${startX} ${startY} C ${startX + dx} ${startY}, ${endX - dx} ${endY}, ${endX} ${endY}`,
      arrowX: endX,
      arrowY: endY,
      midX: (startX + endX) / 2,
      midY: (startY + endY) / 2,
    });
  }

  return { nodes: nodeRects, edges: edgeGeometries, width, height };
}

export function fitTopologyView(
  layout: Pick<TopologyLayout, "width" | "height">,
  viewport: { width: number; height: number },
): TopologyViewTransform {
  const safeW = Math.max(1, viewport.width);
  const safeH = Math.max(1, viewport.height);
  const scale = Math.min(1, Math.max(0.45, Math.min(safeW / Math.max(1, layout.width), safeH / Math.max(1, layout.height))));
  return {
    scale,
    x: (safeW - layout.width * scale) / 2,
    y: (safeH - layout.height * scale) / 2,
  };
}

export function zoomTopologyView(
  view: TopologyViewTransform,
  factor: number,
  anchor: { x: number; y: number },
  minScale = 0.45,
  maxScale = 1.8,
): TopologyViewTransform {
  const nextScale = Math.min(maxScale, Math.max(minScale, view.scale * factor));
  const ratio = nextScale / view.scale;
  return {
    scale: nextScale,
    x: anchor.x - (anchor.x - view.x) * ratio,
    y: anchor.y - (anchor.y - view.y) * ratio,
  };
}
