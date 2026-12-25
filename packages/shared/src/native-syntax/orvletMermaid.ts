// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// First-party zero-dependency strict SVG Mermaid layout engine (specs/native-dependency-diet-and-license-reduction.md).
// Replaces mermaid + @streamdown/mermaid + cytoscape + elkjs + dagre + d3-* (-100+ npm packages).
// Emits pure SVG 1.1 with zero <script>, <foreignObject>, or external URLs (passes TUI admitSvg security checks).

export interface OrvletMermaidConfig {
  theme?: string;
  securityLevel?: string;
  themeVariables?: Record<string, string>;
  [key: string]: unknown;
}

interface FlowNode {
  id: string;
  label: string;
  shape: "rect" | "round" | "diamond" | "circle";
  rank: number;
  order: number;
}

interface FlowEdge {
  from: string;
  to: string;
  label: string;
  dashed: boolean;
  thick: boolean;
}

function esc(s: string): string {
  return s.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;");
}

function resolvePalette(config?: OrvletMermaidConfig) {
  const tv = config?.themeVariables ?? {};
  const isDark = config?.theme === "dark";
  return {
    bg: tv.background ?? (isDark ? "#18181b" : "#ffffff"),
    nodeFill: tv.primaryColor ?? (isDark ? "#27272a" : "#f4f4f5"),
    nodeStroke: tv.primaryBorderColor ?? tv.lineColor ?? (isDark ? "#52525b" : "#a1a1aa"),
    text: tv.primaryTextColor ?? tv.textColor ?? (isDark ? "#f4f4f5" : "#18181b"),
    line: tv.lineColor ?? (isDark ? "#71717a" : "#71717a"),
    accent: tv.secondaryColor ?? (isDark ? "#1e3a5f" : "#e0f2fe"),
  };
}

function parseNodeToken(raw: string): { id: string; label: string; shape: FlowNode["shape"] } {
  const s = raw.trim();
  const patterns: Array<[RegExp, FlowNode["shape"]]> = [
    [/^([A-Za-z0-9_.-]+)\s*\(\((.+)\)\)$/u, "circle"],
    [/^([A-Za-z0-9_.-]+)\s*\((.+)\)$/u, "round"],
    [/^([A-Za-z0-9_.-]+)\s*\{(.+)\}$/u, "diamond"],
    [/^([A-Za-z0-9_.-]+)\s*\[(.+)\]$/u, "rect"],
  ];
  for (const [re, shape] of patterns) {
    const m = re.exec(s);
    if (m) {
      const label = m[2]!.trim().replace(/^"(.*)"$/u, "$1").replace(/^\[(.*)\]$/u, "$1");
      return { id: m[1]!, label, shape };
    }
  }
  const id = s.replace(/[^A-Za-z0-9_.-]/gu, "_") || "n";
  return { id, label: s, shape: "rect" };
}

function renderFlowchartSvg(id: string, lines: string[], dir: string, config?: OrvletMermaidConfig): string {
  const pal = resolvePalette(config);
  const nodes = new Map<string, FlowNode>();
  const edges: FlowEdge[] = [];
  const ensure = (tok: { id: string; label: string; shape: FlowNode["shape"] }) => {
    const existing = nodes.get(tok.id);
    if (!existing) {
      nodes.set(tok.id, { ...tok, rank: 0, order: nodes.size });
    } else if (tok.label !== tok.id && existing.label === existing.id) {
      existing.label = tok.label;
      existing.shape = tok.shape;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/%%.*$/u, "").trim();
    if (!line || /^(subgraph|end|classDef|class|style|linkStyle|click|direction)\b/iu.test(line)) continue;
    const edgeRe = /^(.+?)\s*(-->|-\.->|==>|---|--)\s*(?:\|([^|]*)\|\s*)?(.+)$/u;
    const m = edgeRe.exec(line);
    if (m) {
      const lhs = parseNodeToken(m[1]!);
      const rhs = parseNodeToken(m[4]!);
      ensure(lhs);
      ensure(rhs);
      edges.push({
        from: lhs.id,
        to: rhs.id,
        label: (m[3] ?? "").trim(),
        dashed: m[2]!.includes("."),
        thick: m[2]!.includes("="),
      });
    } else if (/^[A-Za-z0-9_.-]+\s*[[({]/u.test(line)) {
      ensure(parseNodeToken(line));
    }
  }

  if (nodes.size === 0) throw new Error("Parse error: flowchart contains no nodes");

  // Compute topological rank (longest path from roots, bounded for cycles).
  const nodeList = [...nodes.values()];
  for (let pass = 0; pass < nodeList.length; pass += 1) {
    let changed = false;
    for (const e of edges) {
      const src = nodes.get(e.from);
      const tgt = nodes.get(e.to);
      if (src && tgt && tgt.rank < src.rank + 1 && src.rank + 1 < nodeList.length) {
        tgt.rank = src.rank + 1;
        changed = true;
      }
    }
    if (!changed) break;
  }

  const layers = new Map<number, FlowNode[]>();
  for (const n of nodeList) {
    const arr = layers.get(n.rank) ?? [];
    arr.push(n);
    layers.set(n.rank, arr);
  }

  const horizontal = dir === "LR" || dir === "RL";
  const nodeW = 150;
  const nodeH = 44;
  const gapX = horizontal ? 64 : 36;
  const gapY = horizontal ? 32 : 58;
  const pad = 28;
  const coords = new Map<string, { x: number; y: number }>();

  const maxRank = Math.max(...layers.keys());
  let maxCross = 1;
  for (const arr of layers.values()) maxCross = Math.max(maxCross, arr.length);

  for (const [rank, arr] of layers.entries()) {
    const r = dir === "RL" || dir === "BT" ? maxRank - rank : rank;
    arr.forEach((n, idx) => {
      const offset = ((maxCross - arr.length) / 2 + idx);
      const x = horizontal ? pad + r * (nodeW + gapX) : pad + offset * (nodeW + gapX);
      const y = horizontal ? pad + offset * (nodeH + gapY) : pad + r * (nodeH + gapY);
      coords.set(n.id, { x, y });
    });
  }

  const width = Math.max(220, pad * 2 + (horizontal ? (maxRank + 1) * nodeW + maxRank * gapX : maxCross * nodeW + (maxCross - 1) * gapX));
  const height = Math.max(120, pad * 2 + (horizontal ? maxCross * nodeH + (maxCross - 1) * gapY : (maxRank + 1) * nodeH + maxRank * gapY));
  const markerId = `arrow_${id.replace(/[^A-Za-z0-9_-]/gu, "_")}`;

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" id="${esc(id)}" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Mermaid flowchart">`,
    `<defs><marker id="${markerId}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="${esc(pal.line)}" /></marker></defs>`,
    `<rect x="0" y="0" width="${width}" height="${height}" rx="8" fill="${esc(pal.bg)}" />`,
  ];

  for (const e of edges) {
    const a = coords.get(e.from);
    const b = coords.get(e.to);
    if (!a || !b) continue;
    const x1 = horizontal ? a.x + nodeW : a.x + nodeW / 2;
    const y1 = horizontal ? a.y + nodeH / 2 : a.y + nodeH;
    const x2 = horizontal ? b.x : b.x + nodeW / 2;
    const y2 = horizontal ? b.y + nodeH / 2 : b.y;
    const mx = (x1 + x2) / 2;
    const my = (y1 + y2) / 2;
    const d = horizontal
      ? `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`
      : `M ${x1} ${y1} C ${x1} ${my}, ${x2} ${my}, ${x2} ${y2}`;
    parts.push(
      `<path d="${d}" fill="none" stroke="${esc(pal.line)}" stroke-width="${e.thick ? 2.5 : 1.5}"${e.dashed ? ' stroke-dasharray="5 4"' : ""} marker-end="url(#${markerId})" />`,
    );
    if (e.label) {
      parts.push(`<text x="${mx}" y="${my - 5}" text-anchor="middle" font-family="sans-serif" font-size="11" fill="${esc(pal.text)}">${esc(e.label)}</text>`);
    }
  }

  for (const n of nodeList) {
    const c = coords.get(n.id)!;
    const cx = c.x + nodeW / 2;
    const cy = c.y + nodeH / 2;
    if (n.shape === "diamond") {
      parts.push(`<polygon points="${cx},${c.y - 4} ${c.x + nodeW},${cy} ${cx},${c.y + nodeH + 4} ${c.x},${cy}" fill="${esc(pal.nodeFill)}" stroke="${esc(pal.nodeStroke)}" stroke-width="1.5" />`);
    } else if (n.shape === "circle") {
      parts.push(`<ellipse cx="${cx}" cy="${cy}" rx="${nodeW / 2}" ry="${nodeH / 2}" fill="${esc(pal.nodeFill)}" stroke="${esc(pal.nodeStroke)}" stroke-width="1.5" />`);
    } else {
      const rx = n.shape === "round" ? 18 : 6;
      parts.push(`<rect x="${c.x}" y="${c.y}" width="${nodeW}" height="${nodeH}" rx="${rx}" fill="${esc(pal.nodeFill)}" stroke="${esc(pal.nodeStroke)}" stroke-width="1.5" />`);
    }
    const label = n.label.length > 22 ? `${n.label.slice(0, 20)}...` : n.label;
    parts.push(`<text x="${cx}" y="${cy + 4}" text-anchor="middle" font-family="sans-serif" font-size="12" fill="${esc(pal.text)}">${esc(label)}</text>`);
  }

  parts.push("</svg>");
  return parts.join("");
}

function renderSequenceSvg(id: string, lines: string[], config?: OrvletMermaidConfig): string {
  const pal = resolvePalette(config);
  const participants: string[] = [];
  const messages: Array<{ from: string; to: string; text: string; dashed: boolean }> = [];
  const ensure = (p: string) => { if (p && !participants.includes(p)) participants.push(p); };

  for (const raw of lines) {
    const line = raw.replace(/%%.*$/u, "").trim();
    const pMatch = /^(?:participant|actor)\s+([A-Za-z0-9_.-]+)/iu.exec(line);
    if (pMatch) { ensure(pMatch[1]!); continue; }
    const mMatch = /^([A-Za-z0-9_.-]+)\s*(-->>|->>|-->|->)\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/u.exec(line);
    if (mMatch) {
      ensure(mMatch[1]!);
      ensure(mMatch[3]!);
      messages.push({ from: mMatch[1]!, to: mMatch[3]!, text: mMatch[4]!.trim(), dashed: mMatch[2]!.startsWith("--") });
    }
  }
  if (participants.length === 0) throw new Error("Parse error: sequenceDiagram contains no participants");

  const colW = 160;
  const pad = 24;
  const rowH = 42;
  const width = pad * 2 + Math.max(2, participants.length) * colW;
  const height = 90 + Math.max(1, messages.length) * rowH;
  const markerId = `seq_${id.replace(/[^A-Za-z0-9_-]/gu, "_")}`;
  const xOf = (name: string) => pad + participants.indexOf(name) * colW + colW / 2;

  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" id="${esc(id)}" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Mermaid sequence diagram">`,
    `<defs><marker id="${markerId}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="${esc(pal.line)}" /></marker></defs>`,
    `<rect x="0" y="0" width="${width}" height="${height}" rx="8" fill="${esc(pal.bg)}" />`,
  ];
  for (const p of participants) {
    const cx = xOf(p);
    parts.push(`<rect x="${cx - 56}" y="18" width="112" height="32" rx="6" fill="${esc(pal.nodeFill)}" stroke="${esc(pal.nodeStroke)}" stroke-width="1.5" />`);
    parts.push(`<text x="${cx}" y="38" text-anchor="middle" font-family="sans-serif" font-size="12" fill="${esc(pal.text)}">${esc(p)}</text>`);
    parts.push(`<line x1="${cx}" y1="50" x2="${cx}" y2="${height - 16}" stroke="${esc(pal.line)}" stroke-dasharray="4 4" />`);
  }
  messages.forEach((m, idx) => {
    const y = 78 + idx * rowH;
    const x1 = xOf(m.from);
    const x2 = xOf(m.to);
    parts.push(`<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${esc(pal.line)}" stroke-width="1.5"${m.dashed ? ' stroke-dasharray="5 3"' : ""} marker-end="url(#${markerId})" />`);
    parts.push(`<text x="${(x1 + x2) / 2}" y="${y - 6}" text-anchor="middle" font-family="sans-serif" font-size="11" fill="${esc(pal.text)}">${esc(m.text)}</text>`);
  });
  parts.push("</svg>");
  return parts.join("");
}

export function renderMermaidToSvg(id: string, source: string, config?: OrvletMermaidConfig): { svg: string } {
  const lines = source.split(/\r?\n/u).map((l) => l.trim()).filter((l) => l.length > 0 && !l.startsWith("%%"));
  if (lines.length === 0) throw new Error("Parse error: empty Mermaid diagram");
  const header = lines[0]!;
  const body = lines.slice(1);

  const flowMatch = /^(?:flowchart|graph)\s+(TD|TB|LR|RL|BT)\b/iu.exec(header);
  if (flowMatch) return { svg: renderFlowchartSvg(id, body, flowMatch[1]!.toUpperCase(), config) };
  if (/^sequenceDiagram\b/iu.test(header)) return { svg: renderSequenceSvg(id, body, config) };
  if (/^(?:stateDiagram(?:-v2)?|classDiagram|erDiagram|gitGraph|pie|xychart-beta)\b/iu.test(header)) {
    // Normalize state/class/er transitions (`A --> B : label` or `A : label`) into flowchart nodes/edges cleanly.
    const normalized = body.map((line) => {
      const m = /^(.+?)\s*(-->|<--|--\|>|\|\|--o\{|\|\|--\|\{|\}o--\|\|)\s*([^:]+?)(?:\s*:\s*(.*))?$/u.exec(line);
      if (m) return m[4] ? `${m[1]!.trim()} -->|${m[4].trim()}| ${m[3]!.trim()}` : `${m[1]!.trim()} --> ${m[3]!.trim()}`;
      return line;
    });
    return { svg: renderFlowchartSvg(id, normalized.length > 0 ? normalized : ["Start --> End"], "TD", config) };
  }
  throw new Error(`Parse error on line 1: unsupported Mermaid diagram header "${header}"`);
}
