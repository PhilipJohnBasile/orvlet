// `orvlet route` (specs/finished-work-routing.md): explain, record, import-shootout, pin, unpin, list.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { RunContext } from "@orvlet/shared-types";
import { chooseRoute, parseRoute, routeKey, type FinishedTask, type Pin, type Route } from "./model.js";
import { loadRouting, saveRouting } from "./store.js";

const USAGE = `Usage: orvlet route explain --task-kind <kind> [--repo <dir>] [--route <engine/model[@quant]>] [--json]
       orvlet route record --task-kind <kind> --repo <dir> --engine <e> --model <m> [--quant <q>] (--seconds <n> | --failed) [--tool-calls <n>] [--tokens <n>]
       orvlet route import-shootout <report.json> --engine <e> [--quant <q>]
       orvlet route pin --engine <e> --model <m> [--quant <q>] [--task-kind <kind>] [--repo <dir>]
       orvlet route unpin [--task-kind <kind>] [--repo <dir>]
       orvlet route list [--json]`;

export interface RouteCommandDeps { storageRoot?: string; now?: () => number; cwd?: () => string }

const storageRootOf = (deps: RouteCommandDeps): string => deps.storageRoot ?? (process.env.ORVLET_STORAGE_DIR?.trim() || join(homedir(), ".orvlet"));

export function shootoutToFinished(report: { repo: string; models: Array<{ model: string; engine?: string; quant?: string; tasks: Array<{ task: string; passed: boolean; secondsToPass: number | null; toolCalls: number; tokens: number }> }> }, route: { engine: string; quant?: string }, at: number, modelOverride?: string): FinishedTask[] {
  return report.models.flatMap((m) => m.tasks.map((t) => ({
    route: { engine: m.engine ?? route.engine, model: modelOverride ?? m.model, ...((m.quant ?? route.quant) ? { quant: m.quant ?? route.quant } : {}) },
    taskKind: t.task, repo: report.repo, passed: t.passed, secondsToPass: t.secondsToPass, toolCalls: t.toolCalls, tokens: t.tokens, at, source: "shootout" as const,
  })));
}

export async function runRouteCommand(ctx: RunContext, args: string[], deps: RouteCommandDeps = {}): Promise<number> {
  const [sub = "list", ...rest] = args;
  const out = (text: string) => ctx.stdout.write(`${text}\n`);
  const fail = (message: string) => { ctx.stderr.write(`${message}\n`); return 1; };
  let parsed;
  try {
    parsed = parseArgs({ args: rest, allowPositionals: true, strict: true, options: {
      "task-kind": { type: "string" }, repo: { type: "string" }, route: { type: "string" }, engine: { type: "string" }, model: { type: "string" }, quant: { type: "string" },
      seconds: { type: "string" }, failed: { type: "boolean" }, "tool-calls": { type: "string" }, tokens: { type: "string" }, json: { type: "boolean" },
    } });
  } catch (error) {
    return fail(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
  }
  const v = parsed.values;
  const cwd = deps.cwd?.() ?? process.cwd();
  const repoOf = (value: string | undefined): string | undefined => (value === undefined ? undefined : resolve(cwd, value));
  const routeOf = (): Route | string => {
    if (!v.engine || !v.model) return "--engine and --model are required.";
    return { engine: v.engine, model: v.model, ...(v.quant ? { quant: v.quant } : {}) };
  };
  const storageRoot = storageRootOf(deps);
  try {
    const data = await loadRouting(storageRoot);
    switch (sub) {
      case "explain": {
        if (!v["task-kind"]) return fail(`--task-kind is required.\n${USAGE}`);
        const choice = chooseRoute({ taskKind: v["task-kind"], repo: repoOf(v.repo) ?? resolve(cwd), history: data.history, pins: data.pins, ...(v.route ? { override: parseRoute(v.route) } : {}) });
        if (v.json) { out(JSON.stringify({ route: choice.route ? routeKey(choice.route) : null, source: choice.source, reason: choice.reason, ranking: choice.ranking.map((r) => ({ route: routeKey(r.route), samples: r.samples, passRate: r.passRate, medianSeconds: r.medianSeconds, score: r.score, tokens: r.tokens })) })); return 0; }
        out(choice.route ? `Route: ${routeKey(choice.route)} (${choice.source})` : "Route: none");
        out(choice.reason);
        for (const r of choice.ranking) out(`  ${routeKey(r.route)}: ${r.medianSeconds === null ? "no pass" : `${Number(r.medianSeconds.toFixed(1))} s median`}, ${Math.round(r.passRate * r.samples)}/${r.samples} passed, ${r.tokens} tokens avg`);
        return 0;
      }
      case "record": {
        const route = routeOf();
        if (typeof route === "string") return fail(`${route}\n${USAGE}`);
        if (!v["task-kind"] || !v.repo || (v.seconds === undefined) === (v.failed !== true)) return fail(`--task-kind, --repo and exactly one of --seconds or --failed are required.\n${USAGE}`);
        const seconds = v.seconds === undefined ? null : Number(v.seconds);
        if (seconds !== null && !(seconds >= 0)) return fail("--seconds must be a number of at least 0.");
        data.history.push({ route, taskKind: v["task-kind"], repo: repoOf(v.repo)!, passed: seconds !== null, secondsToPass: seconds, toolCalls: Number(v["tool-calls"] ?? 0) || 0, tokens: Number(v.tokens ?? 0) || 0, at: (deps.now ?? Date.now)(), source: "finished" });
        await saveRouting(storageRoot, data);
        out(`Recorded ${v["task-kind"]} on ${routeKey(route)}: ${seconds === null ? "failed" : `${seconds} s to passing tests`}.`);
        return 0;
      }
      case "import-shootout": {
        if (parsed.positionals.length !== 1 || !v.engine) return fail(`A report file and --engine are required.\n${USAGE}`);
        const report = JSON.parse(await readFile(resolve(cwd, parsed.positionals[0]!), "utf8"));
        if (report?.format !== "orvlet.coding-shootout") return fail("That file is not an orvlet.coding-shootout report.");
        const records = shootoutToFinished(report, { engine: v.engine, ...(v.quant ? { quant: v.quant } : {}) }, (deps.now ?? Date.now)());
        data.history.push(...records);
        await saveRouting(storageRoot, data);
        out(`Imported ${records.length} shoot-out results as cold-start evidence.`);
        return 0;
      }
      case "pin": {
        const route = routeOf();
        if (typeof route === "string") return fail(`${route}\n${USAGE}`);
        const pin: Pin = { route, ...(v["task-kind"] ? { taskKind: v["task-kind"] } : {}), ...(v.repo ? { repo: repoOf(v.repo)! } : {}) };
        data.pins = [...data.pins.filter((p) => p.taskKind !== pin.taskKind || p.repo !== pin.repo), pin];
        await saveRouting(storageRoot, data);
        out(`Pinned ${routeKey(route)}${pin.taskKind ? ` for ${pin.taskKind}` : ""}${pin.repo ? ` on ${pin.repo}` : ""}.`);
        return 0;
      }
      case "unpin": {
        const repo = repoOf(v.repo);
        const before = data.pins.length;
        data.pins = data.pins.filter((p) => p.taskKind !== v["task-kind"] || p.repo !== repo);
        await saveRouting(storageRoot, data);
        out(before === data.pins.length ? "No such pin." : "Pin removed.");
        return 0;
      }
      case "list": {
        if (v.json) { out(JSON.stringify({ pins: data.pins, records: data.history.length })); return 0; }
        out(`${data.history.length} measured tasks (${data.history.filter((r) => r.source === "finished").length} finished, ${data.history.filter((r) => r.source === "shootout").length} from shoot-outs); ${data.pins.length} pins.`);
        for (const p of data.pins) out(`  pin ${routeKey(p.route)}${p.taskKind ? ` for ${p.taskKind}` : ""}${p.repo ? ` on ${p.repo}` : ""}`);
        return 0;
      }
      default:
        return fail(`Unknown route command: ${sub}\n${USAGE}`);
    }
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}
