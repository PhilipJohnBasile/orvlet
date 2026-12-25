// Row 1609 pixel/layout instruments for tests/fixtures/ui-flicker-real-app.mjs.
//
// The rAF sampler in the fixture reads DOM geometry; it cannot see a white or black frame the
// compositor paints (for example a background swap or a cleared layer). These helpers add three
// objective measurements per transition:
//   1. Composited frames: Chromium's Page.startScreencast streams every frame the compositor
//      produces (everyNthFrame=1). Each frame is decoded to a luma grid. A frame counts as a
//      flash when more than FLASH_SHARE of its pixels lie outside that pixel's own before/after
//      luma range widened by FLASH_DELTA: a white or black (or any foreign-colour) frame covers
//      large areas, while a pane sliding between its two states moves only edges and text.
//      The frame's mean luma must also leave the before/after mean range by FLASH_MEAN_LUMA:
//      a pane sliding between two surfaces moves pixels out of their per-pixel range but keeps
//      the frame's mean between the two states. Near-white/near-black shares are recorded too.
//   2. Layout shifts: PerformanceObserver("layout-shift") entries recorded during the
//      transition (value, hadRecentInput and the shifted node rects).
//   3. One-frame layout jumps on the rAF samples: a width that holds for exactly one frame and
//      then returns (bounce), or a width outside the start/end range (overshoot).
// Nothing here changes product code or adds a test-only hook; it reads the real window.
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";

const require = createRequire(import.meta.url);
// playwright-core bundles jpeg-js; reuse it instead of adding a dependency.
const { jpegjs } = require("playwright-core/lib/utilsBundle");

export const FLASH_SHARE = 0.08;
export const FLASH_DELTA = 40;
export const FLASH_MEAN_LUMA = 15;
export const SNAP_SHARE = 0.4;
const NEAR_WHITE = 248;
const NEAR_BLACK = 8;

function frameStats(buffer) {
  const image = jpegjs.decode(buffer, { useTArray: true, formatAsRGBA: true });
  const { data, width, height } = image;
  let sum = 0;
  let white = 0;
  let black = 0;
  let n = 0;
  const grid = new Uint8Array(Math.ceil(height / 2) * Math.ceil(width / 2));
  // Sample every 2nd pixel in both directions: plenty for a full-frame share.
  for (let y = 0; y < height; y += 2) {
    for (let x = 0; x < width; x += 2) {
      const i = (y * width + x) * 4;
      const luma = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
      grid[n] = Math.round(luma);
      sum += luma;
      if (luma >= NEAR_WHITE) white += 1;
      if (luma <= NEAR_BLACK) black += 1;
      n += 1;
    }
  }
  return { width, height, grid, luma: Math.round((sum / n) * 10) / 10, white: white / n, black: black / n };
}

/** Starts a compositor screencast on the page; `stop()` returns per-frame stats. */
export async function startFrameCapture(page) {
  const cdp = await page.context().newCDPSession(page);
  const raw = [];
  let lastBefore = null;
  cdp.on("Page.screencastFrame", (event) => {
    raw.push({ ts: event.metadata?.timestamp ?? 0, data: event.data });
    cdp.send("Page.screencastFrameAck", { sessionId: event.sessionId }).catch(() => {});
  });
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 70, maxWidth: 640, maxHeight: 400, everyNthFrame: 1 });
  return {
    /**
     * Starts a transition window. The screencast only emits on damage, so the last frame seen
     * before the window is kept as the steady "before" frame.
     */
    async reset(timeoutMs = 3_000) {
      const end = Date.now() + timeoutMs;
      while (raw.length === 0 && !lastBefore && Date.now() < end) await delay(30);
      if (raw.length > 0) lastBefore = raw[raw.length - 1];
      raw.length = 0;
    },
    /** Frames of the window: [steady before, ...every composited frame since reset]. */
    take() {
      const window = [...(lastBefore ? [lastBefore] : []), ...raw.splice(0)];
      if (window.length > 0) lastBefore = window[window.length - 1];
      return window.map((frame) => {
        const jpeg = Buffer.from(frame.data, "base64");
        return { ts: frame.ts, jpeg, ...frameStats(jpeg) };
      });
    },
    async stop() {
      await cdp.send("Page.stopScreencast").catch(() => {});
      await cdp.detach().catch(() => {});
    },
  };
}

/** Classifies a transition's composited frames against its steady before/after frames. */
export function analyzeFlash(frames) {
  if (frames.length < 2) return { frames: frames.length, flashFrames: [], before: frames[0] ?? null, after: frames[0] ?? null };
  const before = frames[0];
  const after = frames[frames.length - 1];
  const comparable = (f) => f.grid.length === before.grid.length && f.grid.length === after.grid.length;
  const outOfRange = (f) => {
    if (!comparable(f)) return null;
    let out = 0;
    for (let i = 0; i < f.grid.length; i += 1) {
      const a = before.grid[i];
      const b = after.grid[i];
      const v = f.grid[i];
      if (v < Math.min(a, b) - FLASH_DELTA || v > Math.max(a, b) + FLASH_DELTA) out += 1;
    }
    return out / f.grid.length;
  };
  const meanLow = Math.min(before.luma, after.luma) - FLASH_MEAN_LUMA;
  const meanHigh = Math.max(before.luma, after.luma) + FLASH_MEAN_LUMA;
  const middle = frames.slice(1, -1).map((f) => ({ f, out: outOfRange(f) }));
  const flashFrames = middle
    .filter(({ f, out }) => out !== null && out > FLASH_SHARE && (f.luma < meanLow || f.luma > meanHigh))
    .map(({ f, out }) => ({ ts: f.ts, outOfRange: round(out), luma: f.luma, white: round(f.white), black: round(f.black) }));
  const outs = middle.map(({ out }) => out).filter((out) => out !== null);
  return {
    frames: frames.length,
    flashFrames,
    maxOutOfRange: round(outs.length ? Math.max(...outs) : 0),
    incomparableFrames: middle.filter(({ out }) => out === null).length,
    before: { luma: before.luma, white: round(before.white), black: round(before.black) },
    after: { luma: after.luma, white: round(after.white), black: round(after.black) },
    lumaRange: [Math.min(...frames.map((f) => f.luma)), Math.max(...frames.map((f) => f.luma))],
    maxWhite: round(Math.max(...frames.map((f) => f.white))),
    maxBlack: round(Math.max(...frames.map((f) => f.black))),
  };
}

const round = (value) => Math.round(value * 1000) / 1000;

/** Installs a buffered layout-shift observer; `collect()` drains entries since the last call. */
export async function installLayoutShiftObserver(page) {
  await page.evaluate(() => {
    const w = window;
    w.__flickerShifts = [];
    const describe = (node) => {
      if (!(node instanceof Element)) return node?.nodeName ?? null;
      const id = node.id ? `#${node.id}` : "";
      const testId = node.getAttribute("data-testid");
      return `${node.tagName.toLowerCase()}${id}${testId ? `[data-testid=${testId}]` : ""}`;
    };
    const rect = (r) => (r ? [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)] : null);
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        w.__flickerShifts.push({
          t: Math.round(entry.startTime),
          value: Math.round(entry.value * 10000) / 10000,
          hadRecentInput: entry.hadRecentInput,
          sources: (entry.sources ?? []).slice(0, 4).map((s) => ({
            node: describe(s.node),
            previous: rect(s.previousRect),
            current: rect(s.currentRect),
          })),
        });
      }
    }).observe({ type: "layout-shift", buffered: false });
  });
  return {
    async collect() {
      const entries = await page.evaluate(() => window.__flickerShifts.splice(0));
      const total = entries.reduce((sum, e) => sum + e.value, 0);
      const withoutInput = entries.filter((e) => !e.hadRecentInput).reduce((sum, e) => sum + e.value, 0);
      return { count: entries.length, total: round(total), totalWithoutRecentInput: round(withoutInput), entries: entries.slice(0, 6) };
    },
  };
}

/**
 * One-frame layout jumps in a width series from the rAF sampler: a value that holds for exactly
 * one frame before returning to the previous one (bounce), a value outside [start, end]
 * (overshoot), or a snap inside an animation (snapInAnimation: the series animates through
 * intermediate widths but one frame-to-frame step covers more than SNAP_SHARE of the whole
 * travel — the area pops to a new size and only then slides). An instant change (one step) and
 * an even animation produce none of these. `runs` is the run-length series for the receipt.
 */
export function analyzeJumps(series) {
  const values = series.filter((v) => typeof v === "number");
  if (values.length < 3) return { samples: values.length, bounces: 0, overshoots: 0, distinct: new Set(values).size };
  const start = values[0];
  const end = values[values.length - 1];
  const low = Math.min(start, end) - 1;
  const high = Math.max(start, end) + 1;
  let bounces = 0;
  for (let i = 1; i < values.length - 1; i += 1) {
    if (values[i] !== values[i - 1] && Math.abs(values[i + 1] - values[i - 1]) <= 1 && Math.abs(values[i] - values[i - 1]) > 1) bounces += 1;
  }
  const overshoots = values.filter((v) => v < low || v > high).length;
  const travel = Math.abs(end - start);
  let largestStep = 0;
  for (let i = 1; i < values.length; i += 1) largestStep = Math.max(largestStep, Math.abs(values[i] - values[i - 1]));
  const steps = values.slice(1).filter((v, i) => Math.abs(v - values[i]) > 1).length;
  const snapInAnimation = steps > 1 && travel > 0 && largestStep > SNAP_SHARE * travel ? 1 : 0;
  const runs = [];
  for (const v of values) {
    const last = runs[runs.length - 1];
    if (last && last[0] === v) last[1] += 1;
    else runs.push([v, 1]);
  }
  return {
    samples: values.length,
    start,
    end,
    bounces,
    overshoots,
    steps,
    largestStep,
    snapInAnimation,
    distinct: new Set(values).size,
    runs: runs.slice(0, 40),
  };
}
