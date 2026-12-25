// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 2002 (specs/agent-footprint-bench.md): N parallel scripted tasks through the real built CLI
// (`orvlet exec`) against a scripted fake model; reports the runtime's own peak memory, CPU and disk I/O.
// With `--model-url <baseUrl> --model-id <id> --prompt-profile <profile>` the tasks instead run one fixed
// Write task against that already-running real endpoint and record provider token usage.
//   node --import tsx scripts/bench-agent-footprint.mts run --cli <orvlet.cjs> --label before --out <dir>
//   node --import tsx scripts/bench-agent-footprint.mts compare --before a.json --after b.json --out r.md
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { cpus, arch, platform, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createIsolatedHome, startFakeModel } from "../apps/orvlet-cli/packages/cli/test/headless-harness.ts";
import {
  compareTable,
  parseTimeOutput,
  repeatMetrics,
  singleTable,
  summarizeRepeats,
} from "./lib/footprint-report.mjs";
import { blockStorageDelta, blockStorageRate, parseBlockStorageBytes } from "./lib/disk-io.mjs";

const run = promisify(execFile);

/**
 * Cumulative physical bytes of this machine's block devices (`ioreg`), or undefined off macOS / when the
 * read fails. Physical counters, not block-operation counts, so a page-cache-absorbed write is still counted
 * once macOS flushes it (the harness calls `sync` before the closing snapshot).
 */
async function readBlockStorage(): Promise<{ readBytes: number; writeBytes: number; devices: number } | undefined> {
  if (platform() !== "darwin") return undefined;
  const { stdout } = await run("ioreg", ["-c", "IOBlockStorageDriver", "-r", "-d", "1"]).catch(() => ({ stdout: "" }));
  const parsed = parseBlockStorageBytes(stdout);
  return parsed.devices > 0 ? parsed : undefined;
}


async function treeBytes(dir: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) total += await treeBytes(path);
    else total += (await stat(path).catch(() => ({ size: 0 }))).size;
  }
  return total;
}

/** Sums resident set sizes of the given root pids and all their descendants. */
async function sampleTreeRss(roots: Set<number>): Promise<number> {
  const { stdout } = await run("ps", ["-axo", "pid=,ppid=,rss="]);
  const rows = stdout.trim().split("\n").map((line) => line.trim().split(/\s+/u).map(Number));
  const members = new Set(roots);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [pid, ppid] of rows) {
      if (!members.has(pid) && members.has(ppid)) { members.add(pid); grew = true; }
    }
  }
  return rows.filter(([pid]) => members.has(pid)).reduce((sum, [, , rss]) => sum + rss * 1024, 0);
}

/** Cumulative counters of one process, from scripts/native/proc-rusage.c (macOS only, no privileges). */
interface Rusage { pid: number; energyNj: number; diskReadBytes: number; diskWriteBytes: number; physFootprintBytes: number; instructions: number; cycles: number }

async function buildRusageSampler(out: string): Promise<string | undefined> {
  if (platform() !== "darwin") return undefined;
  const binary = join(out, "proc-rusage");
  await run("cc", ["-O2", "-o", binary, join(dirname(fileURLToPath(import.meta.url)), "native/proc-rusage.c")]).catch(() => undefined);
  return stat(binary).then(() => binary, () => undefined);
}

/** The root pids and all descendants, from one `ps` listing. */
async function treePids(roots: Set<number>): Promise<number[]> {
  const { stdout } = await run("ps", ["-axo", "pid=,ppid="]);
  const rows = stdout.trim().split("\n").map((line) => line.trim().split(/\s+/u).map(Number));
  const members = new Set(roots);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [pid, ppid] of rows) if (!members.has(pid) && members.has(ppid)) { members.add(pid); grew = true; }
  }
  return rows.map(([pid]) => pid).filter((pid) => members.has(pid));
}

function payload(kb: number, seed: number): string {
  const line = `orvlet footprint fixture ${seed} 0123456789abcdef\n`;
  return line.repeat(Math.ceil((kb * 1024) / line.length)).slice(0, kb * 1024);
}

/** Real-engine mode: talk to an already-running OpenAI-compatible endpoint instead of the fake model. */
interface RealModel { baseUrl: string; modelId: string; promptProfile: "full" | "compact" | "minimal"; disableFeature?: string }
interface Config { tasks: number; repeats: number; steps: number; payloadKb: number; real?: RealModel }

const REAL_PROMPT = "Use the Write tool to create a file named hello.txt in the current workspace containing exactly the text: footprint-ok. Then reply with the single word DONE.";

async function repeatOnce(cli: string, config: Config, sampler?: string) {
  const model = config.real ? undefined : await startFakeModel((body) => {
    const text = JSON.stringify(body.messages ?? []);
    const dir = /FILES=([^\s"\\]+)/u.exec(text)?.[1] ?? "";
    const done = (Array.isArray(body.messages) ? body.messages : []).filter((m) => (m as { role?: string }).role === "tool").length;
    if (done >= config.steps) return { text: "Footprint task done." };
    return { toolCall: { name: "Write", arguments: { file_path: join(dir, `out-${done}.txt`), content: payload(config.payloadKb, done) } } };
  });
  const homes = await Promise.all(Array.from({ length: config.tasks }, () => config.real
    ? createIsolatedHome(undefined, { contextWindow: 32_768, promptProfile: config.real.promptProfile }, { baseUrl: config.real.baseUrl, modelId: config.real.modelId })
    : createIsolatedHome(model!.port)));
  const timeFlag = platform() === "darwin" ? "-l" : "-v";
  // The idle baseline says how much the machine writes with no task running, so a small run's disk delta can be
  // read against background noise. One second is enough to see a busy machine (builds, indexes) at a glance.
  const idleBefore = await readBlockStorage();
  await new Promise((r) => setTimeout(r, 1000));
  const idleAfter = await readBlockStorage();
  const idleWriteBytesPerSecond = idleBefore && idleAfter
    ? blockStorageRate(blockStorageDelta(idleBefore, idleAfter), 1).writeBytesPerSecond
    : 0;
  const diskBefore = await readBlockStorage();
  const roots = new Set<number>();
  const outputs: string[] = Array.from({ length: config.tasks }, () => "");
  const stdouts: string[] = Array.from({ length: config.tasks }, () => "");
  const codes: Array<number | null> = [];
  let peakSum = 0;
  let peakFootprint = 0;
  let sampling = true;
  // Counters are cumulative, so the largest reading of each pid is its total up to the last sample; a process that
  // starts and exits between two samples is missed, so these are a lower bound.
  const perPid = new Map<number, Rusage>();
  const sampleLoop = (async () => {
    let tick = 0;
    while (sampling) {
      if (roots.size) {
        peakSum = Math.max(peakSum, await sampleTreeRss(roots).catch(() => 0));
        if (sampler && tick % 2 === 0) {
          const pids = await treePids(roots).catch(() => [] as number[]);
          const { stdout } = await run(sampler, pids.map(String)).catch(() => ({ stdout: "" }));
          let footprint = 0;
          for (const line of stdout.split("\n").filter(Boolean)) {
            const reading = JSON.parse(line) as Rusage;
            footprint += reading.physFootprintBytes;
            const known = perPid.get(reading.pid);
            if (!known || reading.energyNj >= known.energyNj) perPid.set(reading.pid, reading);
          }
          peakFootprint = Math.max(peakFootprint, footprint);
        }
      }
      tick += 1;
      await new Promise((r) => setTimeout(r, 50));
    }
  })();
  const started = performance.now();
  await Promise.all(homes.map(async (home, index) => {
    const prompt = config.real ? REAL_PROMPT : `Write ${config.steps} files. FILES=${home.workspace}`;
    const args = [timeFlag, process.execPath, cli, "exec", "--cwd", home.workspace, "--mode", "edit", ...(config.real ? ["--json"] : []), ...(config.real?.disableFeature ? ["--disable", config.real.disableFeature] : []), prompt];
    const child = spawn("/usr/bin/time", args, {
      cwd: home.workspace, env: home.env, stdio: ["ignore", "pipe", "pipe"],
    });
    roots.add(child.pid as number);
    child.stdout.on("data", (c: Buffer) => (stdouts[index] += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (outputs[index] += c.toString("utf8")));
    // A real model can stall; never let one task hang the whole repeat.
    const timer = config.real ? setTimeout(() => child.kill("SIGKILL"), 600_000) : undefined;
    const [code] = (await once(child, "exit")) as [number | null];
    if (timer) clearTimeout(timer);
    roots.delete(child.pid as number);
    codes[index] = code;
  }));
  const wallSeconds = (performance.now() - started) / 1000;
  sampling = false;
  await sampleLoop;
  // Flush what the page cache still holds so the closing physical counter includes this run's writes.
  await run("sync", []).catch(() => undefined);
  const diskAfter = await readBlockStorage();
  const systemDisk = diskBefore && diskAfter
    ? { ...blockStorageDelta(diskBefore, diskAfter), idleWriteBytesPerSecond }
    : undefined;
  const failures: string[] = [];
  const tasks = outputs.map((text, i) => {
    const parsed = parseTimeOutput(text);
    if (codes[i] !== 0 || !parsed) failures.push(`task ${i}: exit ${codes[i]}\n${text.slice(-500)}`);
    return parsed ?? {};
  });
  // Provider-reported token usage per task (real mode only), from the final `result` JSON line.
  const usages = stdouts.map((text) => {
    for (const line of text.split("\n").filter(Boolean).reverse()) {
      try {
        const parsed = JSON.parse(line) as { type?: string; usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number; modelRequestCount?: number } };
        if (parsed.type === "result" && parsed.usage) return parsed.usage;
      } catch { /* not JSON */ }
    }
    return undefined;
  });
  for (const [i, home] of homes.entries()) {
    if (config.real) {
      const ok = await readFile(join(home.workspace, "hello.txt"), "utf8").then((c) => c.includes("footprint-ok"), () => false);
      if (!ok) failures.push(`task ${i}: hello.txt missing or wrong content\n${stdouts[i].slice(-500)}`);
      if (!usages[i]) failures.push(`task ${i}: no usage in --json output`);
    } else {
      for (let s = 0; s < config.steps; s += 1) {
        const ok = await stat(join(home.workspace, `out-${s}.txt`)).then((f) => f.size === config.payloadKb * 1024, () => false);
        if (!ok) failures.push(`task ${i}: out-${s}.txt missing or wrong size`);
      }
    }
  }
  const diskBytes = (await Promise.all(homes.map((h) => treeBytes(h.home)))).reduce((a, b) => a + b, 0);
  await model?.close();
  await Promise.all(homes.map((h) => h.cleanup()));
  if (failures.length) throw new Error(`Footprint run failed:\n${failures.join("\n")}`);
  const counters = [...perPid.values()];
  const total = (key: keyof Rusage) => counters.reduce((sum, reading) => sum + reading[key], 0);
  const metrics = repeatMetrics({
    tasks, peakSumRssBytes: peakSum, wallSeconds, diskBytes,
    rusage: sampler ? {
      energyNj: total("energyNj"), diskReadBytes: total("diskReadBytes"), diskWriteBytes: total("diskWriteBytes"),
      peakFootprintBytes: peakFootprint, instructions: total("instructions"), processes: counters.length,
    } : undefined,
    systemDisk,
  });
  if (!config.real) return metrics;
  const tokenSum = (key: "inputTokens" | "outputTokens" | "totalTokens" | "modelRequestCount") =>
    usages.reduce((sum, u) => sum + (u?.[key] ?? 0), 0);
  return {
    ...metrics,
    tokens: {
      input: tokenSum("inputTokens"), output: tokenSum("outputTokens"),
      total: tokenSum("totalTokens"), modelRequests: tokenSum("modelRequestCount"),
      perTask: usages,
    },
  };
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { values } = parseArgs({
    args: rest,
    options: {
      cli: { type: "string" }, label: { type: "string" }, out: { type: "string" },
      tasks: { type: "string", default: "4" }, repeats: { type: "string", default: "3" },
      steps: { type: "string", default: "3" }, "payload-kb": { type: "string", default: "64" },
      "model-url": { type: "string" }, "model-id": { type: "string" }, "prompt-profile": { type: "string", default: "full" }, "disable-feature": { type: "string" },
      before: { type: "string" }, after: { type: "string" },
    },
  });
  if (command === "compare" && values.before && values.after) {
    const [b, a] = await Promise.all([values.before, values.after].map(async (p) => JSON.parse(await readFile(p, "utf8"))));
    const table = compareTable(b, a);
    if (values.out) { await mkdir(dirname(resolve(values.out)), { recursive: true }); await writeFile(values.out, table); }
    process.stdout.write(table);
    return;
  }
  if (command !== "run" || !values.cli || !values.label || !values.out || (values["model-url"] !== undefined) !== (values["model-id"] !== undefined)) {
    process.stderr.write("Usage: run --cli <orvlet.cjs> --label <name> --out <dir> [--tasks N --repeats R --steps S --payload-kb K] [--model-url <baseUrl> --model-id <id> --prompt-profile full|compact|minimal] | compare --before a.json --after b.json [--out r.md]\n");
    process.exit(2);
  }
  const cli = resolve(values.cli);
  const profile = values["prompt-profile"];
  if (profile !== "full" && profile !== "compact" && profile !== "minimal") { process.stderr.write("--prompt-profile must be full, compact or minimal\n"); process.exit(2); }
  const config: Config = {
    tasks: Number(values.tasks), repeats: Number(values.repeats), steps: Number(values.steps), payloadKb: Number(values["payload-kb"]),
    ...(values["model-url"] ? { real: { baseUrl: values["model-url"], modelId: values["model-id"] as string, promptProfile: profile, ...(values["disable-feature"] ? { disableFeature: values["disable-feature"] } : {}) } } : {}),
  };
  const repeats = [];
  await mkdir(resolve(values.out), { recursive: true });
  const sampler = await buildRusageSampler(resolve(values.out));
  for (let i = 0; i < config.repeats; i += 1) repeats.push(await repeatOnce(cli, config, sampler));
  const report = {
    label: values.label, config, repeats, summary: summarizeRepeats(repeats),
    environment: {
      platform: platform(), arch: arch(), node: process.version, cpuModel: cpus()[0]?.model ?? "unknown",
      totalMemMb: Math.round(totalmem() / 1048576),
      bundleSha256: createHash("sha256").update(await readFile(cli)).digest("hex"),
      scriptSha256: createHash("sha256").update(await readFile(fileURLToPath(import.meta.url))).digest("hex"),
    },
  };
  await mkdir(resolve(values.out), { recursive: true });
  await writeFile(join(values.out, `${values.label}.json`), JSON.stringify(report, null, 2));
  const table = singleTable(report);
  await writeFile(join(values.out, `${values.label}.md`), table);
  process.stdout.write(table);
}

await main();
