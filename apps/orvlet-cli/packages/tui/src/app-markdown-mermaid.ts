// Mermaid diagrams in the terminal transcript (specs/tui.md, "Diagrams, math and links"): flowcharts
// and sequence diagrams are drawn with connectors; common other kinds use structured text. Unknown
// diagram kinds and sources this parser does not understand return undefined for a source fallback.
import { structuredMermaidToText } from "./app-markdown-mermaid-structured.js";

type Direction = "TD" | "LR" | "BT" | "RL";

interface FlowEdge {
  from: string;
  to: string;
  label?: string;
  dashed: boolean;
}

interface Flowchart {
  direction: Direction;
  labels: Map<string, string>;
  order: string[];
  edges: FlowEdge[];
}

/** The widest box or line drawn; longer labels are cut with "…". */
const MAX_LABEL_CHARS = 60;
const HORIZONTAL_CHAIN_MAX_CHARS = 100;

const NODE = /^([A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)*)\s*(\[\[(.*?)\]\]|\[\((.*?)\)\]|\(\((.*?)\)\)|\(\[(.*?)\]\)|\[(.*?)\]|\((.*?)\)|\{\{(.*?)\}\}|\{(.*?)\}|>(.*?)\])?/u;
const EDGE = /^(?:(--|==|-\.)\s+([^-=.>][^>]*?)\s+(-->|==>|\.->|---|===|\.-)|(<-->|-->|---|-\.->|-\.-|==>|===|--o|--x|->)(?:\s*\|([^|]*)\|)?)/u;

function cleanLabel(value: string): string {
  const text = value.replace(/<br\s*\/?>/giu, " ").replace(/^["'`]|["'`]$/gu, "").replace(/\s+/gu, " ").trim();
  return text.length > MAX_LABEL_CHARS ? `${text.slice(0, MAX_LABEL_CHARS - 1)}…` : text;
}

function parseNodeGroup(statement: string, chart: Flowchart): { ids: string[]; rest: string } | undefined {
  const ids: string[] = [];
  let rest = statement;
  for (;;) {
    const match = NODE.exec(rest);
    if (!match) return undefined;
    const id = match[1]!;
    const label = match.slice(3).find((value) => value !== undefined);
    if (label !== undefined) chart.labels.set(id, cleanLabel(label));
    if (!chart.labels.has(id)) chart.labels.set(id, id);
    if (!chart.order.includes(id)) chart.order.push(id);
    ids.push(id);
    rest = rest.slice(match[0].length).trimStart();
    if (!rest.startsWith("&")) return { ids, rest };
    rest = rest.slice(1).trimStart();
  }
}

function parseFlowchart(lines: string[], direction: Direction): Flowchart | undefined {
  const chart: Flowchart = { direction, labels: new Map(), order: [], edges: [] };
  for (const raw of lines) {
    for (const part of raw.split(";")) {
      const statement = part.trim();
      if (!statement || statement.startsWith("%%")) continue;
      if (/^(classDef|class|style|linkStyle|click|direction|subgraph|end)\b/u.test(statement)) continue;
      let group = parseNodeGroup(statement, chart);
      if (!group) return undefined;
      while (group.rest) {
        const edge = EDGE.exec(group.rest);
        if (!edge) return undefined;
        const arrow = edge[3] ?? edge[4] ?? "";
        const label = edge[2] ?? edge[5];
        const next = parseNodeGroup(group.rest.slice(edge[0].length).trimStart(), chart);
        if (!next) return undefined;
        for (const from of group.ids) {
          for (const to of next.ids) {
            if (chart.edges.length >= 512) return undefined;
            chart.edges.push({
              from,
              to,
              ...(label?.trim() ? { label: cleanLabel(label) } : {}),
              dashed: arrow.includes(".") || (edge[1] ?? "").includes("."),
            });
          }
        }
        group = next;
      }
    }
  }
  return chart.order.length > 0 ? chart : undefined;
}

/** The nodes in path order when the chart is one unbranched chain covering every node. */
function chainOf(chart: Flowchart): string[] | undefined {
  if (chart.edges.length !== chart.order.length - 1) return undefined;
  const next = new Map<string, FlowEdge>();
  const incoming = new Set<string>();
  for (const edge of chart.edges) {
    if (next.has(edge.from) || incoming.has(edge.to)) return undefined;
    next.set(edge.from, edge);
    incoming.add(edge.to);
  }
  const start = chart.order.find((id) => !incoming.has(id));
  if (!start) return undefined;
  const chain = [start];
  while (next.has(chain[chain.length - 1]!)) {
    const to = next.get(chain[chain.length - 1]!)!.to;
    if (chain.includes(to)) return undefined;
    chain.push(to);
  }
  return chain.length === chart.order.length ? chain : undefined;
}

function box(label: string): string[] {
  const width = [...label].length + 2;
  return [`┌${"─".repeat(width)}┐`, `│ ${label} │`, `└${"─".repeat(width)}┘`];
}

function arrowText(edge: FlowEdge | undefined): string {
  const line = edge?.dashed ? "╌╌" : "──";
  return edge?.label ? `${line} ${edge.label} ${line}▶` : `${line}▶`;
}

function drawFlowchart(chart: Flowchart): string {
  const label = (id: string) => chart.labels.get(id) ?? id;
  const chain = chainOf(chart);
  const edgeFrom = (id: string) => chart.edges.find((edge) => edge.from === id);
  if (chain) {
    const ordered = chart.direction === "BT" || chart.direction === "RL" ? [...chain].reverse() : chain;
    const edgeBetween = (a: string, b: string) =>
      chart.edges.find((edge) => (edge.from === a && edge.to === b) || (edge.from === b && edge.to === a));
    if (chart.direction === "LR" || chart.direction === "RL") {
      const parts = ordered.map((id, index) =>
        index === 0 ? `[${label(id)}]` : ` ${arrowText(edgeBetween(ordered[index - 1]!, id))} [${label(id)}]`,
      );
      const line = parts.join("");
      if ([...line].length <= HORIZONTAL_CHAIN_MAX_CHARS) return line;
    }
    const lines: string[] = [];
    ordered.forEach((id, index) => {
      if (index > 0) {
        const edge = edgeBetween(ordered[index - 1]!, id);
        lines.push(`  ${edge?.dashed ? "╎" : "│"}${edge?.label ? ` ${edge.label}` : ""}`, "  ▼");
      }
      lines.push(...box(label(id)));
    });
    return lines.join("\n");
  }
  const lines: string[] = [];
  for (const id of chart.order) {
    const outgoing = chart.edges.filter((edge) => edge.from === id);
    for (const edge of outgoing) lines.push(`[${label(id)}] ${arrowText(edge)} [${label(edge.to)}]`);
    if (outgoing.length === 0 && !chart.edges.some((edge) => edge.to === id) && !edgeFrom(id)) lines.push(`[${label(id)}]`);
  }
  return lines.join("\n");
}

const SEQUENCE_MESSAGE = /^([\w .-]+?)\s*(-->>|->>|-->|->|--x|-x|--\)|-\))\s*([+-]?)([\w .-]+?)\s*:\s*(.*)$/u;

function drawSequence(lines: string[]): string | undefined {
  const names = new Map<string, string>();
  const out: string[] = [];
  let depth = 0;
  const name = (id: string) => names.get(id.trim()) ?? id.trim();
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("%%") || /^(autonumber|activate|deactivate)\b/u.test(line)) continue;
    const participant = /^(participant|actor)\s+(\S+)(?:\s+as\s+(.+))?$/u.exec(line);
    if (participant) {
      names.set(participant[2]!, cleanLabel(participant[3] ?? participant[2]!));
      continue;
    }
    const message = SEQUENCE_MESSAGE.exec(line);
    if (message) {
      const dashed = message[2]!.startsWith("--");
      const head = message[2]!.endsWith("x") ? "x" : "▶";
      out.push(`${"  ".repeat(depth)}${name(message[1]!)} ${dashed ? "╌╌" : "──"}${head} ${name(message[4]!)}: ${cleanLabel(message[5]!)}`);
      continue;
    }
    const note = /^Note\s+(left of|right of|over)\s+([^:]+):\s*(.*)$/iu.exec(line);
    if (note) {
      out.push(`${"  ".repeat(depth)}(note ${note[1]!.toLowerCase()} ${note[2]!.split(",").map(name).join(", ")}: ${cleanLabel(note[3]!)})`);
      continue;
    }
    const block = /^(loop|alt|else|opt|par|and|critical|break|rect)\b\s*(.*)$/u.exec(line);
    if (block) {
      if (block[1] === "else" || block[1] === "and") out.push(`${"  ".repeat(Math.max(0, depth - 1))}${block[1]} ${block[2]}`.trimEnd());
      else {
        out.push(`${"  ".repeat(depth)}${block[1]} ${block[2]}`.trimEnd());
        depth += 1;
      }
      continue;
    }
    if (line === "end") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    return undefined;
  }
  return out.length > 0 ? out.join("\n") : undefined;
}

/** Draws a Mermaid diagram as text, or undefined when this kind or this source is not supported. */
export function mermaidToText(source: string): string | undefined {
  if (source.length > 16_384 || source.split("\n").length > 500) return undefined;
  const lines = source.split(/\r?\n/u).filter((line) => line.trim() && !line.trim().startsWith("%%"));
  // `graph LR; A-->B` puts statements on the header line.
  const [header = "", ...sameLine] = (lines[0]?.trim() ?? "").split(";");
  const flow = /^(graph|flowchart)(?:\s+(TD|TB|LR|RL|BT))?\s*$/iu.exec(header.trim());
  if (flow) {
    const raw = (flow[2] ?? "TD").toUpperCase();
    const direction: Direction = raw === "TB" ? "TD" : (raw as Direction);
    const chart = parseFlowchart([sameLine.join(";"), ...lines.slice(1)], direction);
    return chart ? drawFlowchart(chart) : undefined;
  }
  if (/^sequenceDiagram\b/u.test(header)) return drawSequence(lines.slice(1));
  return structuredMermaidToText(source);
}

/** The kind of a Mermaid diagram, for the fallback notice ("classDiagram"). */
export function mermaidKind(source: string): string {
  const header = source.split(/\r?\n/u).find((line) => line.trim() && !line.trim().startsWith("%%"))?.trim() ?? "";
  return header.split(/\s+/u)[0] || "diagram";
}
