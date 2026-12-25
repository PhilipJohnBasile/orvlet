// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// First-party zero-dependency GPU-composited SVG Chart renderers (replaces recharts + victory-vendor + d3-*).
import * as React from "react";
import {
  Bar,
  CartesianGrid,
  Cell,
  Legend,
  Line,
  Pie,
  ReferenceLine,
  ResponsiveContainer,
  Scatter,
  SizeContext,
  Tooltip,
  XAxis,
  YAxis,
  type DefaultLegendContentProps,
  type DefaultTooltipContentProps,
  type DotItemDotProps,
  type LegendPayloadItem,
  type TooltipPayloadItem,
  type TooltipValueType,
} from "./orvletChartsPrimitives.js";

export {
  Bar,
  CartesianGrid,
  Cell,
  Legend,
  Line,
  Pie,
  ReferenceLine,
  ResponsiveContainer,
  Scatter,
  Tooltip,
  XAxis,
  YAxis,
  type DefaultLegendContentProps,
  type DefaultTooltipContentProps,
  type DotItemDotProps,
  type LegendPayloadItem,
  type TooltipPayloadItem,
  type TooltipValueType,
};

function parseRadius(r: number | string | undefined, maxR: number, fallbackRatio: number): number {
  if (typeof r === "number") return r;
  if (typeof r === "string" && r.endsWith("%")) {
    const pct = Number.parseFloat(r) / 100;
    return Number.isFinite(pct) ? maxR * pct : maxR * fallbackRatio;
  }
  return maxR * fallbackRatio;
}

function arcPath(cx: number, cy: number, rIn: number, rOut: number, startRad: number, endRad: number): string {
  const sweep = Math.min(endRad - startRad, Math.PI * 1.9999);
  const large = sweep > Math.PI ? 1 : 0;
  const x0 = cx + rOut * Math.cos(startRad);
  const y0 = cy + rOut * Math.sin(startRad);
  const x1 = cx + rOut * Math.cos(startRad + sweep);
  const y1 = cy + rOut * Math.sin(startRad + sweep);
  if (rIn <= 0.01) return `M ${cx} ${cy} L ${x0} ${y0} A ${rOut} ${rOut} 0 ${large} 1 ${x1} ${y1} Z`;
  const ix0 = cx + rIn * Math.cos(startRad + sweep);
  const iy0 = cy + rIn * Math.sin(startRad + sweep);
  const ix1 = cx + rIn * Math.cos(startRad);
  const iy1 = cy + rIn * Math.sin(startRad);
  return `M ${x0} ${y0} A ${rOut} ${rOut} 0 ${large} 1 ${x1} ${y1} L ${ix0} ${iy0} A ${rIn} ${rIn} 0 ${large} 0 ${ix1} ${iy1} Z`;
}

function renderTooltipOverlay(
  tooltipEl: React.ReactElement | undefined,
  active: boolean,
  label: string | number | undefined,
  payload: TooltipPayloadItem[],
  pos: { x: number; y: number },
) {
  if (!active || !tooltipEl || payload.length === 0) return null;
  const content = (tooltipEl.props as { content?: React.ReactNode | ((p: DefaultTooltipContentProps) => React.ReactNode) }).content;
  if (!content) return null;
  const rendered =
    typeof content === "function"
      ? content({ active: true, payload, label })
      : React.isValidElement(content)
        ? React.cloneElement(content as React.ReactElement<DefaultTooltipContentProps>, { active: true, payload, label })
        : content;
  return (
    <div style={{ position: "absolute", left: `${Math.max(8, pos.x)}px`, top: `${Math.max(8, pos.y)}px`, pointerEvents: "none", zIndex: 30, transform: "translate3d(8px, -100%, 0)" }}>
      {rendered}
    </div>
  );
}

export function PieChart({
  children,
  margin = { top: 4, right: 4, bottom: 4, left: 4 },
}: {
  children?: React.ReactNode;
  margin?: { top?: number; right?: number; bottom?: number; left?: number };
  accessibilityLayer?: boolean;
}) {
  const size = React.useContext(SizeContext);
  const [hovered, setHovered] = React.useState<{ idx: number; x: number; y: number } | null>(null);
  const list = React.Children.toArray(children).filter(React.isValidElement);
  const pieEl = list.find((el) => el.type === Pie);
  const tooltipEl = list.find((el) => el.type === Tooltip);
  if (!pieEl) return null;

  const pieProps = pieEl.props as React.ComponentProps<typeof Pie>;
  const data = pieProps.data ?? [];
  const cells = React.Children.toArray(pieProps.children).filter(React.isValidElement);
  const w = Math.max(80, size.width);
  const h = Math.max(80, size.height);
  const pad = Math.max(margin.top ?? 0, margin.right ?? 0, margin.bottom ?? 0, margin.left ?? 0);
  const maxR = Math.max(12, Math.min(w, h) / 2 - pad);
  const rIn = parseRadius(pieProps.innerRadius, maxR, 0);
  const rOut = parseRadius(pieProps.outerRadius, maxR, 0.86);
  const cx = w / 2;
  const cy = h / 2;
  const total = data.reduce((sum, row) => sum + Math.max(0, Number(row[pieProps.dataKey] ?? 0)), 0) || 1;
  const padRad = ((pieProps.paddingAngle ?? 0) * Math.PI) / 180;

  let cursor = -Math.PI / 2;
  const slices = data.map((row, idx) => {
    const value = Math.max(0, Number(row[pieProps.dataKey] ?? 0));
    const span = (value / total) * Math.PI * 2;
    const start = cursor + (data.length > 1 ? padRad / 2 : 0);
    const end = cursor + Math.max(0.01, span - (data.length > 1 ? padRad : 0));
    cursor += span;
    const fill = (cells[idx]?.props as { fill?: string } | undefined)?.fill ?? (typeof row.color === "string" ? row.color : "currentColor");
    const name = String(row[pieProps.nameKey ?? "name"] ?? idx);
    return { idx, value, name, fill, d: arcPath(cx, cy, rIn, rOut, start, end), row };
  });

  const activeSlice = hovered !== null ? slices[hovered.idx] : undefined;
  const payload: TooltipPayloadItem[] = activeSlice
    ? [{ name: activeSlice.name, dataKey: pieProps.dataKey, value: activeSlice.value, color: activeSlice.fill, payload: activeSlice.row }]
    : [];

  return (
    <div style={{ position: "relative", width: "100%", height: "100%" }}>
      <svg className="recharts-surface" width="100%" height="100%" viewBox={`0 0 ${w} ${h}`} role="img" aria-label="Pie chart">
        {slices.map((s) => (
          <path
            key={s.name}
            d={s.d}
            fill={s.fill}
            stroke={pieProps.stroke ?? "none"}
            strokeWidth={pieProps.strokeWidth ?? 0}
            className="recharts-sector"
            onMouseMove={(e) => {
              const rect = e.currentTarget.ownerSVGElement?.getBoundingClientRect();
              if (rect) setHovered({ idx: s.idx, x: e.clientX - rect.left, y: e.clientY - rect.top });
            }}
            onMouseLeave={() => setHovered(null)}
          />
        ))}
      </svg>
      {renderTooltipOverlay(tooltipEl, hovered !== null, activeSlice?.name, payload, hovered ?? { x: cx, y: cy })}
    </div>
  );
}

function CartesianChartImpl({
  data = [],
  margin = { top: 8, right: 16, bottom: 20, left: 36 },
  children,
}: {
  data?: ReadonlyArray<Record<string, any>>;
  margin?: { top?: number; right?: number; bottom?: number; left?: number };
  children?: React.ReactNode;
  accessibilityLayer?: boolean;
}) {
  const size = React.useContext(SizeContext);
  const [hovered, setHovered] = React.useState<{ idx: number; x: number; y: number } | null>(null);
  const flat: React.ReactElement[] = [];
  const collect = (node: React.ReactNode) => {
    React.Children.forEach(node, (child) => {
      if (Array.isArray(child)) child.forEach(collect);
      else if (React.isValidElement(child)) {
        if (child.type === React.Fragment) collect((child.props as { children?: React.ReactNode }).children);
        else flat.push(child);
      }
    });
  };
  collect(children);

  const xProps = (flat.find((el) => el.type === XAxis)?.props ?? {}) as React.ComponentProps<typeof XAxis>;
  const yProps = (flat.find((el) => el.type === YAxis)?.props ?? {}) as React.ComponentProps<typeof YAxis>;
  const gridEl = flat.find((el) => el.type === CartesianGrid);
  const tooltipEl = flat.find((el) => el.type === Tooltip);
  const refLines = flat.filter((el) => el.type === ReferenceLine);
  const seriesEls = flat.filter((el) => el.type === Line || el.type === Bar || el.type === Scatter);
  const xKey = xProps.dataKey ?? "label";
  const w = Math.max(120, size.width);
  const h = Math.max(40, size.height);
  const ml = yProps.hide ? (margin.left ?? 4) : Math.max(margin.left ?? 24, yProps.width ?? 42);
  const mr = margin.right ?? 16;
  const mt = margin.top ?? 8;
  const mb = xProps.hide ? (margin.bottom ?? 4) : Math.max(margin.bottom ?? 20, 22);
  const pw = Math.max(10, w - ml - mr);
  const ph = Math.max(10, h - mt - mb);

  const keys = seriesEls.map((el) => String((el.props as { dataKey: string }).dataKey));
  let yMin = Infinity;
  let yMax = -Infinity;
  for (const row of data) for (const k of keys) { const v = Number(row[k]); if (Number.isFinite(v)) { yMin = Math.min(yMin, v); yMax = Math.max(yMax, v); } }
  for (const rl of refLines) { const rv = Number((rl.props as { y?: number }).y); if (Number.isFinite(rv)) { yMin = Math.min(yMin, rv); yMax = Math.max(yMax, rv); } }
  if (!Number.isFinite(yMin)) { yMin = 0; yMax = 1; }
  if (yProps.domain && typeof yProps.domain[0] === "number" && typeof yProps.domain[1] === "number") {
    [yMin, yMax] = [yProps.domain[0], yProps.domain[1]];
  } else {
    if (yMin > 0 && yProps.scale !== "log") yMin = 0;
    if (yMax <= yMin) yMax = yMin + 1;
  }

  const isLog = yProps.scale === "log" && yMin > 0 && yMax > yMin;
  const yToPx = (v: number): number => {
    const t = isLog ? (Math.log10(Math.max(yMin, v)) - Math.log10(yMin)) / (Math.log10(yMax) - Math.log10(yMin)) : (v - yMin) / (yMax - yMin);
    return mt + ph * (1 - Math.max(0, Math.min(1, t)));
  };
  const numericX = xProps.type === "number" && data.length > 0 && data.every((r) => Number.isFinite(Number(r[xKey])));
  const xNums = numericX ? data.map((r) => Number(r[xKey])) : [];
  const xMin = numericX ? Math.min(...xNums) : 0;
  const xMax = numericX ? Math.max(...xNums) : Math.max(1, data.length - 1);
  const xToPx = (idx: number): number => {
    if (data.length <= 1) return ml + pw / 2;
    if (numericX && xMax > xMin) return ml + ((Number(data[idx]![xKey]) - xMin) / (xMax - xMin)) * pw;
    return ml + (idx / (data.length - 1)) * pw;
  };

  const barSeries = seriesEls.filter((el) => el.type === Bar);
  const hoveredRow = hovered !== null ? data[hovered.idx] : undefined;
  const tooltipPayload: TooltipPayloadItem[] = hoveredRow
    ? seriesEls.map((el) => {
        const p = el.props as { dataKey: string; stroke?: string; fill?: string; name?: string };
        return { name: p.name ?? p.dataKey, dataKey: p.dataKey, value: hoveredRow[p.dataKey] as TooltipValueType, color: p.stroke ?? p.fill, payload: hoveredRow };
      })
    : [];

  return (
    <div style={{ position: "relative", width: "100%", height: "100%" }}>
      <svg
        className="recharts-surface"
        width="100%"
        height="100%"
        viewBox={`0 0 ${w} ${h}`}
        role="img"
        aria-label="Chart"
        onMouseMove={(e) => {
          if (data.length === 0) return;
          const rect = e.currentTarget.getBoundingClientRect();
          const rx = ((e.clientX - rect.left) / Math.max(1, rect.width)) * w;
          let bestIdx = 0;
          let bestDist = Infinity;
          for (let i = 0; i < data.length; i += 1) {
            const d = Math.abs(xToPx(i) - rx);
            if (d < bestDist) { bestDist = d; bestIdx = i; }
          }
          setHovered({ idx: bestIdx, x: e.clientX - rect.left, y: e.clientY - rect.top });
        }}
        onMouseLeave={() => setHovered(null)}
      >
        {gridEl && (
          <g className="recharts-cartesian-grid">
            {[0, 0.25, 0.5, 0.75, 1].map((t) => (
              <line key={t} x1={ml} x2={ml + pw} y1={mt + ph * t} y2={mt + ph * t} stroke="#ccc" strokeDasharray={(gridEl.props as { strokeDasharray?: string }).strokeDasharray ?? "3 3"} />
            ))}
          </g>
        )}
        {refLines.map((rl, idx) => {
          const p = rl.props as React.ComponentProps<typeof ReferenceLine>;
          if (typeof p.y !== "number") return null;
          const y = yToPx(p.y);
          const lbl = typeof p.label === "string" ? p.label : p.label?.value;
          return (
            <g key={idx} className="recharts-reference-line">
              <line x1={ml} x2={ml + pw} y1={y} y2={y} stroke={p.stroke ?? "#ccc"} strokeDasharray={p.strokeDasharray ?? "4 4"} />
              {lbl && <text x={ml + pw - 4} y={y - 4} textAnchor="end" fontSize={10} fill="currentColor">{lbl}</text>}
            </g>
          );
        })}
        {seriesEls.map((el, sIdx) => {
          if (el.type === Bar) {
            const p = el.props as React.ComponentProps<typeof Bar>;
            const bIdx = barSeries.indexOf(el);
            const groupW = Math.max(6, (pw / Math.max(1, data.length)) * 0.72);
            const barW = Math.max(2, groupW / Math.max(1, barSeries.length));
            return (
              <g key={p.dataKey}>
                {data.map((row, i) => {
                  const val = Number(row[p.dataKey]);
                  if (!Number.isFinite(val)) return null;
                  const bx = ml + (i + 0.5) * (pw / Math.max(1, data.length)) - groupW / 2 + bIdx * barW;
                  const by = yToPx(val);
                  return <rect key={i} x={bx} y={by} width={barW - 1} height={Math.max(1, mt + ph - by)} fill={p.fill ?? "currentColor"} rx={2} />;
                })}
              </g>
            );
          }
          if (el.type === Scatter) {
            const p = el.props as React.ComponentProps<typeof Scatter>;
            return <g key={p.dataKey}>{data.map((row, i) => Number.isFinite(Number(row[p.dataKey])) ? <circle key={i} cx={xToPx(i)} cy={yToPx(Number(row[p.dataKey]))} r={3.5} fill={p.fill ?? "currentColor"} /> : null)}</g>;
          }
          const p = el.props as React.ComponentProps<typeof Line>;
          const segs: string[] = [];
          let open = false;
          const dots: React.ReactNode[] = [];
          data.forEach((row, i) => {
            const raw = row[p.dataKey];
            const val = raw === null || raw === undefined ? NaN : Number(raw);
            if (!Number.isFinite(val)) { if (!p.connectNulls) open = false; return; }
            const cx = xToPx(i);
            const cy = yToPx(val);
            segs.push(`${open ? "L" : "M"} ${cx.toFixed(1)} ${cy.toFixed(1)}`);
            open = true;
            if (typeof p.dot === "function") dots.push(<React.Fragment key={i}>{p.dot({ cx, cy, stroke: p.stroke, index: i, payload: row })}</React.Fragment>);
            else if (p.dot === true) dots.push(<circle key={i} cx={cx} cy={cy} r={3} fill={p.stroke ?? "currentColor"} />);
          });
          return (
            <g key={p.dataKey ?? sIdx}>
              {segs.length > 0 && <path d={segs.join(" ")} fill="none" stroke={p.stroke ?? "currentColor"} strokeWidth={p.strokeWidth ?? 2} strokeDasharray={p.strokeDasharray} strokeLinejoin="round" strokeLinecap="round" />}
              {dots}
            </g>
          );
        })}
        {!yProps.hide && (
          <g className="recharts-cartesian-axis-tick">
            {[0, 0.5, 1].map((t) => {
              const val = isLog ? Math.pow(10, Math.log10(yMin) + t * (Math.log10(yMax) - Math.log10(yMin))) : yMin + t * (yMax - yMin);
              return <text key={t} x={ml - 6} y={yToPx(val) + 3} textAnchor="end" fontSize={10}>{yProps.tickFormatter ? yProps.tickFormatter(val, Math.round(t * 2)) : String(Math.round(val))}</text>;
            })}
          </g>
        )}
        {!xProps.hide && data.length > 0 && (
          <g className="recharts-cartesian-axis-tick">
            {data.map((row, idx) => {
              const step = Math.max(1, Math.ceil(data.length / 7));
              if (idx !== 0 && idx !== data.length - 1 && idx % step !== 0) return null;
              const text = xProps.tickFormatter ? xProps.tickFormatter(row[xKey], idx) : String(row[xKey] ?? "");
              return text ? <text key={idx} x={xToPx(idx)} y={h - 4} textAnchor="middle" fontSize={10}>{text}</text> : null;
            })}
          </g>
        )}
      </svg>
      {renderTooltipOverlay(tooltipEl, hovered !== null, hoveredRow ? String(hoveredRow.tooltipLabel ?? hoveredRow[xKey] ?? "") : undefined, tooltipPayload, hovered ?? { x: ml, y: mt })}
    </div>
  );
}

export const LineChart = CartesianChartImpl;
export const ComposedChart = CartesianChartImpl;
