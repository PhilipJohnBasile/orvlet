// Environment-agnostic scenario replay. jsdom and Chromium supply an Env; the components come in as
// parameters because jsdom must install its module stubs before the timeline is imported.
import React, { Profiler, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { ProfileCollector } from "./collector.js";
import { profilerSink, rowRenderLog } from "./sink.js";
import { FINAL_SENTENCE, RESIZE_SEQUENCE, buildMarkdown, chunkPrefixes, turnRows, type FixtureRow } from "./fixtures.js";
import { percentile } from "./stats.js";

export const SCENARIOS = ["streamed-chat", "long-transcript", "layout-resize"] as const;
export type ScenarioName = (typeof SCENARIOS)[number];
const FRAME_MS = 1000 / 60;
const LONG_TASK_MS = 50;

export interface Env {
  readonly target: "jsdom" | "chromium";
  document: Document;
  now(): number;
  act(fn: () => void | Promise<void>): Promise<void>;
  nextFrame(): Promise<number>;
  /** Long tasks reported by the platform, or undefined when it has no Long Tasks API. */
  watchLongTasks(): () => { count: number; totalMs: number } | undefined;
}

export interface Components {
  ConversationTimeline: ComponentType<Record<string, unknown>>;
  Providers: ComponentType<{ children: React.ReactNode }>;
}

export interface RunResult {
  regions: Record<string, { renders: number; actualMs: number; selfMs: number }>;
  longTaskCount: number;
  longTaskMs: number;
  frameGapMax: number;
  frameGapP95: number;
  commits: number;
  /** Renders of turns other than the streaming one, per streaming commit (the mount commit is not included). */
  oldTurnRendersPerCommit: number[];
  completed: boolean;
}

const rowContext = { workspacePath: "/project", workspaceIdentity: "perf:/project", sessionId: "task", theme: "light", codePreviewSettings: {} };

export async function runScenario(name: ScenarioName, env: Env, parts: Components): Promise<RunResult> {
  const { ConversationTimeline, Providers } = parts;
  const collector = new ProfileCollector();
  profilerSink.onRender = collector.onRender;
  const host = env.document.createElement("div");
  host.style.cssText = "width:960px;height:720px;position:relative;display:flex;flex-direction:column;overflow:hidden";
  env.document.body.append(host);
  const root = createRoot(host);
  const history: FixtureRow[] = [];
  if (name === "long-transcript") {
    for (let i = 0; i < 120; i += 1) history.push(...turnRows(i, buildMarkdown(1, 100 + i), false));
  }
  const liveIndex = name === "long-transcript" ? 120 : 0;
  const stream = chunkPrefixes(buildMarkdown(name === "streamed-chat" ? 6 : 4), name === "streamed-chat" ? 160 : 220);
  const render = (text: string) => {
    const rows = [...history, ...turnRows(liveIndex, text, text.length < stream[stream.length - 1]!.length)];
    root.render(
      <Providers>
        <Profiler id="ConversationTimeline" onRender={collector.onRender}>
          <ConversationTimeline rows={rows} totalCount={rows.length} sessionKey="task" rowContext={rowContext}
            sessionPhase="running" hideTurnNavigator />
        </Profiler>
      </Providers>,
    );
  };
  const stopLongTasks = env.watchLongTasks();
  const frames: number[] = [];
  let watching = true;
  const framePump = (async () => { while (watching) frames.push(await env.nextFrame()); })();
  const stepDurations: number[] = [];
  let commits = 0;
  const oldTurnRendersPerCommit: number[] = [];
  await env.act(async () => render(stream[0]!));
  for (const [index, text] of stream.entries()) {
    if (name === "layout-resize" && index % 4 === 0) {
      const [w, h] = RESIZE_SEQUENCE[(index / 4) % RESIZE_SEQUENCE.length]!;
      host.style.width = `${w}px`;
      host.style.height = `${h}px`;
    }
    const logStart = rowRenderLog.length;
    const start = env.now();
    await env.act(async () => render(text));
    stepDurations.push(env.now() - start);
    commits += 1;
    oldTurnRendersPerCommit.push(rowRenderLog.slice(logStart).filter((id) => id !== liveIndex * 2 + 2).length);
    await env.nextFrame();
  }
  watching = false;
  await framePump;
  const platformLongTasks = stopLongTasks();
  const completed = (host.textContent ?? "").includes(FINAL_SENTENCE);
  await env.act(async () => root.unmount());
  host.remove();
  const gaps = frames.slice(1).map((t, i) => Math.max(0, t - frames[i]! - FRAME_MS));
  const derived = stepDurations.filter((ms) => ms > LONG_TASK_MS);
  return {
    regions: collector.result(),
    longTaskCount: platformLongTasks?.count ?? derived.length,
    longTaskMs: platformLongTasks?.totalMs ?? derived.reduce((a, b) => a + b, 0),
    frameGapMax: gaps.length ? Math.max(...gaps) : 0,
    frameGapP95: percentile(gaps, 95),
    commits,
    oldTurnRendersPerCommit,
    completed,
  };
}
