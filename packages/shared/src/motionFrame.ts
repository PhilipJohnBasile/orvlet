import { type MotionAnimation, type MotionDocument, type MotionElement, TOKEN } from "./motionDocument.js";
// ---------------------------------------------------------------------------------------------
// Time and frame evaluation

export function motionDurationMs(doc: Pick<MotionDocument, "scenes">): number {
  return doc.scenes.reduce((sum, scene) => sum + scene.durationMs, 0);
}
export function motionFrameCount(doc: Pick<MotionDocument, "scenes" | "fps">): number {
  return Math.max(1, Math.ceil((motionDurationMs(doc) * doc.fps) / 1000));
}
export function motionFrameTimeMs(doc: Pick<MotionDocument, "fps">, index: number): number {
  return (index * 1000) / doc.fps;
}
export function motionSceneStarts(doc: Pick<MotionDocument, "scenes">): number[] {
  const starts: number[] = [];
  let at = 0;
  for (const scene of doc.scenes) {
    starts.push(at);
    at += scene.durationMs;
  }
  return starts;
}

export function formatMotionNumber(value: number): string {
  if (Number.isInteger(value)) return String(value);
  return String(Number(value.toFixed(2)));
}

export interface ResolvedPoint {
  label: string;
  value: number;
}
interface ResolvedBase {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  opacity: number;
  scale: number;
  progress: number;
}
export type ResolvedElement =
  | (ResolvedBase & { type: "text"; text: string; fontSize: number; color: string; align: "left" | "center" })
  | (ResolvedBase & { type: "shape"; shape: "rect" | "ellipse"; fill: string })
  | (ResolvedBase & {
      type: "chart";
      chartType: "bar" | "line";
      title: string | undefined;
      points: ResolvedPoint[];
      color: string;
      textColor: string;
    })
  | (ResolvedBase & { type: "image"; assetId: string });

export interface MotionFrame {
  timeMs: number;
  sceneId: string;
  sceneIndex: number;
  sceneTimeMs: number;
  width: number;
  height: number;
  background: string;
  elements: ResolvedElement[];
}

function ease(kind: "linear" | "easeInOut", t: number): number {
  return kind === "easeInOut" ? t * t * (3 - 2 * t) : t;
}

function animated(
  element: MotionElement,
  property: MotionAnimation["property"],
  base: number,
  sceneTimeMs: number,
): number {
  const list = element.animations
    .filter((animation) => animation.property === property)
    .sort((a, b) => a.startMs - b.startMs);
  let value = base;
  for (const [index, animation] of list.entries()) {
    if (sceneTimeMs < animation.startMs) {
      if (index === 0) value = animation.from;
      break;
    }
    if (sceneTimeMs >= animation.endMs) {
      value = animation.to;
      continue;
    }
    const u = (sceneTimeMs - animation.startMs) / (animation.endMs - animation.startMs);
    value = animation.from + (animation.to - animation.from) * ease(animation.easing, u);
    break;
  }
  return value;
}

export function resolveMotionText(text: string, inputs: MotionDocument["inputs"]): string {
  return text.replace(TOKEN, (_, name: string) => {
    const input = inputs[name];
    if (!input) return `{{${name}}}`;
    return input.type === "number" ? formatMotionNumber(input.value) : input.value;
  });
}

/** The frame at document time `timeMs`, clamped to `[0, duration]`. Pure and deterministic. */
export function evaluateMotionFrame(doc: MotionDocument, rawTimeMs: number): MotionFrame {
  const duration = motionDurationMs(doc);
  const timeMs = Math.min(duration, Math.max(0, Number.isFinite(rawTimeMs) ? rawTimeMs : 0));
  const starts = motionSceneStarts(doc);
  let sceneIndex = doc.scenes.length - 1;
  for (let index = 0; index < doc.scenes.length; index += 1) {
    if (timeMs < starts[index]! + doc.scenes[index]!.durationMs) {
      sceneIndex = index;
      break;
    }
  }
  const scene = doc.scenes[sceneIndex]!;
  const sceneTimeMs = Math.min(scene.durationMs, timeMs - starts[sceneIndex]!);
  const elements: ResolvedElement[] = [];
  for (const element of scene.elements) {
    if (sceneTimeMs < (element.fromMs ?? 0)) continue;
    if (element.toMs !== undefined && sceneTimeMs >= element.toMs) continue;
    const base: ResolvedBase = {
      id: element.id,
      x: animated(element, "x", element.x, sceneTimeMs),
      y: animated(element, "y", element.y, sceneTimeMs),
      w: element.w,
      h: element.h,
      opacity: Math.min(1, Math.max(0, animated(element, "opacity", element.opacity, sceneTimeMs))),
      scale: Math.max(0.01, animated(element, "scale", 1, sceneTimeMs)),
      progress: Math.min(1, Math.max(0, animated(element, "progress", 1, sceneTimeMs))),
    };
    if (element.type === "text")
      elements.push({
        ...base,
        type: "text",
        text: resolveMotionText(element.text, doc.inputs),
        fontSize: element.fontSize,
        color: element.color,
        align: element.align,
      });
    else if (element.type === "shape")
      elements.push({ ...base, type: "shape", shape: element.shape, fill: element.fill });
    else if (element.type === "chart")
      elements.push({
        ...base,
        type: "chart",
        chartType: element.chartType,
        title: element.title,
        color: element.color,
        textColor: element.textColor,
        points: element.points.map((point) => {
          const input = point.input === undefined ? undefined : doc.inputs[point.input];
          return {
            label: point.label,
            value: input && input.type === "number" ? input.value : point.value,
          };
        }),
      });
    else elements.push({ ...base, type: "image", assetId: element.assetId });
  }
  return {
    timeMs,
    sceneId: scene.id,
    sceneIndex,
    sceneTimeMs,
    width: doc.width,
    height: doc.height,
    background: doc.background,
    elements,
  };
}

/** Frame `index` of the export: evaluated at `index * 1000 / fps`. */
export function evaluateMotionExportFrame(doc: MotionDocument, index: number): MotionFrame {
  return evaluateMotionFrame(doc, motionFrameTimeMs(doc, index));
}

// ---------------------------------------------------------------------------------------------
// Chart geometry shared by the preview and the exporter

export interface ChartBar {
  x: number;
  y: number;
  w: number;
  h: number;
  label: string;
  valueText: string;
}
export interface ChartGeometry {
  kind: "bar" | "line";
  titleY: number;
  plot: { x: number; y: number; w: number; h: number };
  baselineY: number;
  bars: ChartBar[];
  line: Array<{ x: number; y: number; label: string; valueText: string }>;
}

/** Pixel layout of a chart inside its box. `progress` grows bars and reveals line points. */
export function chartGeometry(
  element: Extract<ResolvedElement, { type: "chart" }>,
  titleHeight = 20,
  labelHeight = 16,
): ChartGeometry {
  const hasTitle = Boolean(element.title);
  const plot = {
    x: element.x + 8,
    y: element.y + (hasTitle ? titleHeight + 12 : 8) + 16,
    w: Math.max(1, element.w - 16),
    h: Math.max(1, element.h - (hasTitle ? titleHeight + 12 : 8) - 16 - labelHeight - 8),
  };
  const values = element.points.map((point) => point.value);
  const high = Math.max(0, ...values);
  const low = Math.min(0, ...values);
  const span = high - low || 1;
  const yOf = (value: number) => plot.y + plot.h - ((value - low) / span) * plot.h;
  const baselineY = yOf(0);
  const slot = plot.w / element.points.length;
  const bars: ChartBar[] = [];
  const line: ChartGeometry["line"] = [];
  element.points.forEach((point, index) => {
    const cx = plot.x + slot * index + slot / 2;
    const valueText = formatMotionNumber(point.value);
    if (element.chartType === "bar") {
      const w = Math.max(1, slot * 0.6);
      const target = yOf(point.value);
      const top = baselineY + (target - baselineY) * element.progress;
      bars.push({
        x: cx - w / 2,
        y: Math.min(top, baselineY),
        w,
        h: Math.max(0, Math.abs(baselineY - top)),
        label: point.label,
        valueText,
      });
    } else if (index <= (element.points.length - 1) * element.progress + 1e-9) {
      line.push({ x: cx, y: yOf(point.value), label: point.label, valueText });
    }
  });
  return { kind: element.chartType, titleY: element.y + 8, plot, baselineY, bars, line };
}

// ---------------------------------------------------------------------------------------------
// Export disclosure

export interface MotionDisclosure {
  code: "non-ascii-text";
  elementId: string;
  detail: string;
}

/** Things the exporter cannot draw faithfully; the export refuses until they are accepted. */
export function motionExportDisclosures(doc: MotionDocument): MotionDisclosure[] {
  const result: MotionDisclosure[] = [];
  const nonAscii = (text: string) => /[^\x20-\x7e\n]/.test(text);
  for (const scene of doc.scenes)
    for (const element of scene.elements) {
      const texts: string[] = [];
      if (element.type === "text") texts.push(resolveMotionText(element.text, doc.inputs));
      if (element.type === "chart") {
        if (element.title) texts.push(element.title);
        for (const point of element.points) texts.push(point.label);
      }
      if (texts.some(nonAscii))
        result.push({
          code: "non-ascii-text",
          elementId: element.id,
          detail: "The exporter draws printable ASCII only; other characters are replaced with '?'.",
        });
    }
  for (const input of Object.values(doc.inputs))
    if (input.type === "text" && nonAscii(input.value) && !result.some((item) => item.elementId === "inputs"))
      result.push({ code: "non-ascii-text", elementId: "inputs", detail: "A text input holds non-ASCII characters." });
  return result;
}

