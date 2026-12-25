import { z } from "zod";
import { MOTION_LIMITS, type MotionAnimation, type MotionDocument, SHA256, canonicalMotionJson, motionDocumentSchema } from "./motionDocument.js";
// ---------------------------------------------------------------------------------------------
// Chart snapshot to motion (dashboard to animation)

export const chartSnapshotSchema = z
  .object({
    chartId: z.string().min(1).max(128),
    title: z.string().min(1).max(80),
    sourceHash: z.string().regex(SHA256),
    queryHash: z.string().regex(SHA256),
    resultHash: z.string().regex(SHA256),
    rows: z
      .array(z.object({ label: z.string().min(1).max(40), value: z.number().finite().min(-1e9).max(1e9) }).strict())
      .min(1)
      .max(MOTION_LIMITS.maxChartPoints),
  })
  .strict();
export type ChartSnapshot = z.infer<typeof chartSnapshotSchema>;

/** The hash a snapshot's `resultHash` must equal: sha-256 of `canonicalMotionJson(rows)`. */
export function chartSnapshotResultText(rows: ChartSnapshot["rows"]): string {
  return canonicalMotionJson(rows);
}

export function motionFromChartSnapshot(
  rawSnapshot: unknown,
  sha256Hex: (text: string) => string,
  options: { width?: number; height?: number; fps?: MotionDocument["fps"] } = {},
): MotionDocument {
  const snapshot = chartSnapshotSchema.parse(rawSnapshot);
  if (sha256Hex(chartSnapshotResultText(snapshot.rows)) !== snapshot.resultHash)
    throw new Error("The chart rows do not match the cited result hash; the snapshot was not used.");
  const width = options.width ?? 640;
  const height = options.height ?? 360;
  const total = snapshot.rows.reduce((sum, row) => sum + row.value, 0);
  const top = snapshot.rows.reduce((best, row) => (row.value > best.value ? row : best));
  const base = { opacity: 1, animations: [] as MotionAnimation[] };
  return motionDocumentSchema.parse({
    schema: 1,
    title: snapshot.title,
    width,
    height,
    fps: options.fps ?? 15,
    background: "#ffffff",
    inputs: {
      total: { type: "number", value: total },
      top: { type: "text", value: top.label },
    },
    assets: {},
    scenes: [
      {
        id: "scene-chart",
        name: "Chart",
        durationMs: 3000,
        elements: [
          {
            ...base,
            id: "title",
            type: "text",
            x: 24,
            y: 16,
            w: width - 48,
            h: 40,
            text: snapshot.title,
            fontSize: 24,
            color: "#111111",
            align: "left",
            animations: [{ property: "opacity", startMs: 0, endMs: 500, from: 0, to: 1, easing: "linear" }],
          },
          {
            ...base,
            id: "chart",
            type: "chart",
            x: 24,
            y: 72,
            w: width - 48,
            h: height - 96,
            chartType: "bar",
            points: snapshot.rows.map((row) => ({ label: row.label, value: row.value })),
            color: "#2f6fed",
            textColor: "#222222",
            animations: [{ property: "progress", startMs: 300, endMs: 2300, from: 0, to: 1, easing: "easeInOut" }],
          },
        ],
      },
      {
        id: "scene-summary",
        name: "Summary",
        durationMs: 2000,
        elements: [
          {
            ...base,
            id: "summary",
            type: "text",
            x: 24,
            y: Math.round(height / 2 - 24),
            w: width - 48,
            h: 48,
            text: "Total {{total}}, highest {{top}}",
            fontSize: 24,
            color: "#111111",
            align: "left",
          },
        ],
      },
    ],
    source: {
      kind: "chart-snapshot",
      chartId: snapshot.chartId,
      sourceHash: snapshot.sourceHash,
      queryHash: snapshot.queryHash,
      resultHash: snapshot.resultHash,
    },
    audio: null,
  });
}

/** A small silent starter (no cited source): a title, a bar chart and a summary using inputs. */
export function starterMotionDocument(): MotionDocument {
  const base = { opacity: 1, animations: [] as MotionAnimation[] };
  return motionDocumentSchema.parse({
    schema: 1,
    title: "Starter animation",
    width: 640,
    height: 360,
    fps: 15,
    background: "#ffffff",
    inputs: { total: { type: "number", value: 90 } },
    assets: {},
    scenes: [
      {
        id: "scene-1",
        name: "Intro",
        durationMs: 3000,
        elements: [
          {
            ...base,
            id: "title",
            type: "text",
            x: 24,
            y: 16,
            w: 592,
            h: 40,
            text: "Quarterly results",
            fontSize: 24,
            color: "#111111",
            align: "left",
            animations: [{ property: "opacity", startMs: 0, endMs: 600, from: 0, to: 1, easing: "linear" }],
          },
          {
            ...base,
            id: "chart",
            type: "chart",
            x: 24,
            y: 72,
            w: 592,
            h: 264,
            chartType: "bar",
            points: [
              { label: "Q1", value: 20 },
              { label: "Q2", value: 30 },
              { label: "Q3", value: 40 },
            ],
            color: "#2f6fed",
            textColor: "#222222",
            animations: [{ property: "progress", startMs: 300, endMs: 2300, from: 0, to: 1, easing: "easeInOut" }],
          },
        ],
      },
      {
        id: "scene-2",
        name: "Summary",
        durationMs: 2000,
        elements: [
          {
            ...base,
            id: "summary",
            type: "text",
            x: 24,
            y: 156,
            w: 592,
            h: 48,
            text: "Total: {{total}}",
            fontSize: 32,
            color: "#111111",
            align: "left",
          },
        ],
      },
    ],
    audio: null,
  });
}

