import { cp, lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { execFile, fork } from "node:child_process";
import { monitorEventLoopDelay, PerformanceObserver, performance } from "node:perf_hooks";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

export async function withState<T>(source: string | undefined, run: (dir: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-benchmark-"));
  try {
    if (source)
      await cp(source, dir, {
        recursive: true,
        filter: async (path) => {
          const info = await lstat(path);
          if (!info.isDirectory() && !info.isFile()) throw new Error("Unsupported state entry.");
          return true;
        },
      });
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export type Metrics = Record<string, number>;

export interface DriftMetric {
  firstHalf: number;
  secondHalf: number;
  delta: number;
  ratio: number;
}

export interface DriftReport {
  rssBytes: DriftMetric;
  loopP95Ms: DriftMetric;
}

export function calculateDrift(runs: Metrics[]): DriftReport | undefined {
  if (runs.length < 2) return undefined;
  const mid = Math.floor(runs.length / 2);
  const first = runs.slice(0, mid);
  const second = runs.slice(runs.length - mid);
  const avg = (list: Metrics[], key: string) =>
    list.reduce((sum, r) => sum + (r[key] ?? 0), 0) / list.length;

  const firstRss = avg(first, "rssBytes");
  const secondRss = avg(second, "rssBytes");
  const rssDelta = secondRss - firstRss;

  const firstLoop = avg(first, "loopP95Ms");
  const secondLoop = avg(second, "loopP95Ms");
  const loopDelta = secondLoop - firstLoop;

  return {
    rssBytes: {
      firstHalf: firstRss,
      secondHalf: secondRss,
      delta: rssDelta,
      ratio: firstRss > 0 ? rssDelta / firstRss : 0,
    },
    loopP95Ms: {
      firstHalf: firstLoop,
      secondHalf: secondLoop,
      delta: loopDelta,
      ratio: firstLoop > 0 ? loopDelta / firstLoop : 0,
    },
  };
}

export function formatSummaryMarkdown(report: {
  machine: string;
  mode?: string;
  metrics?: Metrics;
  runs?: Metrics[];
  noise?: Metrics;
  comparison?: Record<string, { delta: number; regression: boolean }>;
  drift?: DriftReport;
  soakDurationMs?: number;
}): string {
  const lines: string[] = [];
  lines.push("# Local Host Benchmark Summary\n");
  lines.push(`- **Machine**: \`${report.machine}\``);
  if (report.mode) lines.push(`- **Mode**: \`${report.mode}\``);
  if (report.runs) lines.push(`- **Runs**: ${report.runs.length}`);
  if (report.soakDurationMs !== undefined)
    lines.push(`- **Soak Duration**: ${report.soakDurationMs.toFixed(2)} ms`);
  lines.push("");

  if (report.comparison) {
    lines.push("## Comparison Results\n");
    lines.push("| Metric | Delta | Status |");
    lines.push("| :--- | :--- | :--- |");
    for (const [key, res] of Object.entries(report.comparison)) {
      const pct = (res.delta * 100).toFixed(2);
      const sign = res.delta > 0 ? "+" : "";
      const status = res.regression ? "⚠️ Regression" : "✅ OK";
      lines.push(`| \`${key}\` | ${sign}${pct}% | ${status} |`);
    }
    lines.push("");
  } else if (report.metrics) {
    lines.push("## Metrics Summary\n");
    lines.push("| Metric | Mean Value | Noise Floor |");
    lines.push("| :--- | :--- | :--- |");
    for (const [key, val] of Object.entries(report.metrics)) {
      const noise =
        report.noise?.[key] !== undefined ? `${(report.noise[key]! * 100).toFixed(2)}%` : "N/A";
      const formatted = key.endsWith("Bytes")
        ? `${(val / (1024 * 1024)).toFixed(2)} MB (${Math.round(val)} B)`
        : `${val.toFixed(2)} ms`;
      lines.push(`| \`${key}\` | ${formatted} | ${noise} |`);
    }
    lines.push("");
  }

  if (report.drift) {
    lines.push("## Soak Drift (First Half vs Second Half)\n");
    lines.push("| Metric | First Half Avg | Second Half Avg | Drift (Δ) | Drift Ratio |");
    lines.push("| :--- | :--- | :--- | :--- | :--- |");
    const fmtRss = (b: number) => `${(b / (1024 * 1024)).toFixed(2)} MB`;
    const fmtMs = (m: number) => `${m.toFixed(3)} ms`;
    const rss = report.drift.rssBytes;
    const rssSign = rss.delta > 0 ? "+" : "";
    lines.push(
      `| \`rssBytes\` | ${fmtRss(rss.firstHalf)} | ${fmtRss(rss.secondHalf)} | ${rssSign}${fmtRss(rss.delta)} | ${rssSign}${(rss.ratio * 100).toFixed(2)}% |`,
    );
    const loop = report.drift.loopP95Ms;
    const loopSign = loop.delta > 0 ? "+" : "";
    lines.push(
      `| \`loopP95Ms\` | ${fmtMs(loop.firstHalf)} | ${fmtMs(loop.secondHalf)} | ${loopSign}${fmtMs(loop.delta)} | ${loopSign}${(loop.ratio * 100).toFixed(2)}% |`,
    );
    lines.push("");
  }

  return lines.join("\n");
}

export function compare(base: Metrics, candidate: Metrics, noise: Metrics = {}) {
  if (!Object.keys(base).length || Object.keys(candidate).length !== Object.keys(base).length)
    throw new Error("Benchmark metric schema mismatch.");
  return Object.fromEntries(
    Object.entries(base).map(([key, value]) => {
      if (![value, candidate[key], noise[key] ?? 0].every((n) => Number.isFinite(n) && n >= 0))
        throw new Error("Invalid metric: " + key);
      const delta = (candidate[key] - value) / Math.max(value, 1);
      return [key, { delta, regression: delta > Math.max(0.1, noise[key] ?? 0) }];
    }),
  );
}
export function noiseFloor(pairs: [Metrics, Metrics][]) {
  const noise: Metrics = {};
  for (const [a, b] of pairs)
    for (const [key, result] of Object.entries(compare(a, b)))
      noise[key] = Math.max(noise[key] ?? 0, Math.abs(result.delta));
  return noise;
}

export async function scriptedIteration(dir: string): Promise<Metrics> {
  const run = await promisify(execFile)(
    process.execPath,
    ["--import", "tsx", fileURLToPath(import.meta.url), "measure", dir],
    { timeout: 60_000, killSignal: "SIGKILL" },
  );
  return JSON.parse(run.stdout);
}

async function measure(dir: string): Promise<Metrics> {
  const loop = monitorEventLoopDelay({ resolution: 5 });
  let gcMs = 0;
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) gcMs += entry.duration;
  });
  observer.observe({ entryTypes: ["gc"] });
  loop.enable();
  const cpu = process.cpuUsage();
  const start = performance.now();
  const child = fork(fileURLToPath(import.meta.url), ["scripted-provider"], {
    cwd: dir,
    execArgv: [],
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  try {
    await once(child, "spawn");
    const [ready] = await once(child, "message", { signal: AbortSignal.timeout(10_000) });
    const [
      { createStdioServer, wrapDuplexStreams },
      { ServiceCollection },
      { ChannelClient, SocketProtocol },
      { parseForgeRemote },
    ] = await Promise.all([
      import("../packages/server/src/stdio.ts"),
      import("../packages/services/src/collection.ts"),
      import("../packages/rpc/src/index.ts"),
      import("../packages/services/src/git/forge/forgeRemote.ts"),
    ]);
    const timeout = AbortSignal.timeout(10_000);
    const threads = new Map<string, string>();
    const path = join(dir, "benchmark-thread.json");
    await writeFile(path, JSON.stringify(Array.from({ length: 4096 }, (_, i) => "turn-" + i)), {
      flag: "wx",
    });
    const service = new ServiceCollection().register(
      { channelName: "scripted" },
      {
        async turn(id: string) {
          const [message] = await new Promise<[string]>((resolve, reject) => {
            const finish = (reply: string) => {
              if (reply !== "reply-" + id) return;
              cleanup();
              resolve([reply]);
            };
            const abort = () => {
              cleanup();
              reject(new Error("Provider timeout."));
            };
            const cleanup = () => {
              child.off("message", finish);
              timeout.removeEventListener("abort", abort);
            };
            timeout.throwIfAborted();
            child.on("message", finish);
            timeout.addEventListener("abort", abort, { once: true });
            child.send(id);
          });
          return message;
        },
        async open() {
          return JSON.parse(await readFile(path, "utf8")).length;
        },
        async create(id: string) {
          threads.set(
            id,
            parseForgeRemote("https://github.com/fixture/thread-" + id + ".git").repo,
          );
        },
        async remove(id: string) {
          threads.delete(id);
        },
      },
    );
    const connect = () => {
      const incoming = new PassThrough();
      const outgoing = new PassThrough();
      const client = new ChannelClient(new SocketProtocol(wrapDuplexStreams(outgoing, incoming)));
      const server = createStdioServer(service, wrapDuplexStreams(incoming, outgoing));
      return {
        channel: client.getChannel("scripted"),
        close: async () => {
          client.dispose();
          await server.stop();
        },
      };
    };
    const first = connect();
    timeout.throwIfAborted();
    const startupMs = performance.now() - start;
    const pipeline = performance.now();
    await Promise.all(["one", "two", "three"].map((id) => first.channel.call("turn", [id])));
    const turnMs = performance.now() - pipeline;
    const concurrentActiveTasksMs = turnMs;
    const open = performance.now();
    if ((await first.channel.call("open")) !== 4096) throw new Error("Invalid thread.");
    const largeThreadOpenMs = performance.now() - open;
    const reconnect = performance.now();
    await first.close();
    const next = connect();
    await next.channel.call("turn", ["reconnect"]);
    const reconnectMs = performance.now() - reconnect;
    const churn = performance.now();
    for (let i = 0; i < 16; i++) {
      await next.channel.call("create", [String(i)]);
      await next.channel.call("remove", [String(i)]);
    }
    const threadChurnMs = performance.now() - churn;
    const forgeChurnMs = threadChurnMs;
    await next.close();
    const snapshot = once(child, "message", { signal: timeout });
    child.send("snapshot");
    const [provider] = await snapshot;
    const usage = process.cpuUsage(cpu);
    return {
      startupMs,
      turnMs,
      concurrentActiveTasksMs,
      largeThreadOpenMs,
      reconnectMs,
      threadChurnMs,
      forgeChurnMs,
      rssBytes: process.memoryUsage().rss,
      childRssBytes: Math.max(Number(ready), provider.rss),
      childCpuMs: provider.cpuMs,
      cpuMs: (usage.user + usage.system) / 1000,
      gcMs,
      loopP50Ms: loop.percentile(50) / 1e6,
      loopP95Ms: loop.percentile(95) / 1e6,
      loopP99Ms: loop.percentile(99) / 1e6,
    };
  } finally {
    child.kill();
    loop.disable();
    observer.disconnect();
  }
}
if (process.argv[2] === "scripted-provider" && process.send) {
  const initialCpu = process.cpuUsage();
  process.on("disconnect", () => process.exit(0));
  process.on("message", (turn: string) => {
    const cpu = process.cpuUsage(initialCpu);
    process.send?.(
      turn === "snapshot"
        ? { rss: process.memoryUsage().rss, cpuMs: (cpu.user + cpu.system) / 1000 }
        : "reply-" + turn,
    );
  });
  process.send(process.memoryUsage().rss);
}
export const machine = hostname();

if (process.argv[2] === "measure" && process.argv[1] === fileURLToPath(import.meta.url))
  process.stdout.write(JSON.stringify(await measure(process.argv[3]!)));
