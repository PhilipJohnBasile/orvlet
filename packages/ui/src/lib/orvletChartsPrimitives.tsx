// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Declarative marker components and shared types for Orvlet's GPU-composited SVG Chart primitives.
import * as React from "react";

export type TooltipValueType = number | string | ReadonlyArray<number | string>;

export interface TooltipPayloadItem<TValue = TooltipValueType, TName = number | string> {
  name?: TName;
  dataKey?: string | number;
  value?: TValue;
  color?: string;
  type?: string;
  payload?: Record<string, unknown>;
}

export interface DefaultTooltipContentProps<TValue = TooltipValueType, TName = number | string> {
  active?: boolean;
  payload?: TooltipPayloadItem<TValue, TName>[];
  label?: string | number;
  labelFormatter?: (label: React.ReactNode, payload: TooltipPayloadItem<TValue, TName>[]) => React.ReactNode;
  formatter?: (
    value: TValue,
    name: TName,
    item: TooltipPayloadItem<TValue, TName>,
    index: number,
    payload: unknown,
  ) => React.ReactNode;
  accessibilityLayer?: boolean;
}

export interface LegendPayloadItem {
  value?: string;
  dataKey?: string | number;
  color?: string;
  type?: string;
}

export interface DefaultLegendContentProps {
  payload?: LegendPayloadItem[];
  verticalAlign?: "top" | "bottom" | "middle";
}

export interface DotItemDotProps {
  cx?: number;
  cy?: number;
  stroke?: string;
  fill?: string;
  index?: number;
  payload?: Record<string, unknown>;
}

export interface ChartSize {
  width: number;
  height: number;
}

export const SizeContext = React.createContext<ChartSize>({ width: 320, height: 200 });

export function ResponsiveContainer({
  children,
  initialDimension = { width: 320, height: 200 },
  className,
}: {
  children?: React.ReactNode;
  initialDimension?: ChartSize;
  width?: number | string;
  height?: number | string;
  className?: string;
}) {
  const ref = React.useRef<HTMLDivElement>(null);
  const [size, setSize] = React.useState<ChartSize>(initialDimension);

  React.useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect && rect.width > 0 && rect.height > 0) {
        setSize({ width: Math.round(rect.width), height: Math.round(rect.height) });
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  return (
    <div
      ref={ref}
      className={className}
      style={{ width: "100%", height: "100%", contain: "layout style paint", transform: "translate3d(0,0,0)" }}
    >
      <SizeContext.Provider value={size}>{children}</SizeContext.Provider>
    </div>
  );
}

export function Tooltip(_props: {
  cursor?: boolean | Record<string, unknown>;
  content?: React.ReactNode | ((props: DefaultTooltipContentProps) => React.ReactNode);
  formatter?: DefaultTooltipContentProps["formatter"];
  labelFormatter?: DefaultTooltipContentProps["labelFormatter"];
  labelClassName?: string;
  [key: string]: unknown;
}) {
  return null;
}

export function Legend(_props: { content?: React.ReactNode; verticalAlign?: "top" | "bottom" | "middle"; [key: string]: unknown }) {
  return null;
}

export function CartesianGrid(_props: { strokeDasharray?: string; vertical?: boolean; horizontal?: boolean; [key: string]: unknown }) {
  return null;
}

export function XAxis(_props: {
  dataKey?: string;
  hide?: boolean;
  type?: "category" | "number";
  tickFormatter?: (value: any, index: number) => string;
  tickLine?: boolean;
  axisLine?: boolean;
  tickMargin?: number;
  interval?: number | "preserveStartEnd" | "preserveEnd" | "preserveStart";
  [key: string]: unknown;
}) {
  return null;
}

export function YAxis(_props: {
  hide?: boolean;
  domain?: [number | string, number | string];
  scale?: "linear" | "log" | "auto";
  tickFormatter?: (value: any, index: number) => string;
  tickLine?: boolean;
  axisLine?: boolean;
  width?: number;
  [key: string]: unknown;
}) {
  return null;
}

export function ReferenceLine(_props: {
  y?: number;
  x?: number | string;
  stroke?: string;
  strokeDasharray?: string;
  label?: string | { value?: string; position?: string; fill?: string; fontSize?: number };
  [key: string]: unknown;
}) {
  return null;
}

export function Cell(_props: { fill?: string; stroke?: string; key?: React.Key }) {
  return null;
}

export function Pie(_props: {
  data: ReadonlyArray<any>;
  dataKey: string;
  nameKey?: string;
  innerRadius?: number | string;
  outerRadius?: number | string;
  paddingAngle?: number;
  stroke?: string;
  strokeWidth?: number;
  children?: React.ReactNode;
  [key: string]: unknown;
}) {
  return null;
}

export function Line(_props: {
  dataKey: string;
  stroke?: string;
  strokeWidth?: number;
  strokeDasharray?: string;
  dot?: boolean | ((props: DotItemDotProps) => React.ReactNode);
  activeDot?: boolean | Record<string, unknown>;
  type?: string;
  connectNulls?: boolean;
  isAnimationActive?: boolean;
  name?: string;
  [key: string]: unknown;
}) {
  return null;
}

export function Bar(_props: {
  dataKey: string;
  fill?: string;
  radius?: number | [number, number, number, number];
  isAnimationActive?: boolean;
  name?: string;
  [key: string]: unknown;
}) {
  return null;
}

export function Scatter(_props: {
  dataKey: string;
  fill?: string;
  shape?: string;
  isAnimationActive?: boolean;
  name?: string;
  [key: string]: unknown;
}) {
  return null;
}
