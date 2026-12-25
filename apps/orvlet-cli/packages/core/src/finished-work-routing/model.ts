// Finished-work model routing (specs/finished-work-routing.md): pure choice of the route with the best measured
// time to passing tests. No I/O.
export interface Route { engine: string; model: string; quant?: string }
export interface FinishedTask {
  route: Route;
  taskKind: string;
  repo: string;
  passed: boolean;
  secondsToPass: number | null;
  toolCalls: number;
  tokens: number;
  at: number;
  source: "finished" | "shootout";
}
export interface Pin { route: Route; taskKind?: string; repo?: string }
export type RouteSource = "override" | "pin" | "finished-repo" | "finished-kind" | "shootout" | "none";
export interface RouteScore { route: Route; samples: number; passRate: number; medianSeconds: number | null; score: number | null; tokens: number }
export interface RouteChoice { route: Route | null; source: RouteSource; reason: string; ranking: RouteScore[] }

export const MIN_FINISHED_SAMPLES = 2;

export const routeKey = (route: Route): string => `${route.engine}/${route.model}${route.quant ? `@${route.quant}` : ""}`;

/** `engine/model[@quant]` as printed by {@link routeKey}. */
export function parseRoute(text: string): Route {
  const slash = text.indexOf("/");
  if (slash < 1 || slash === text.length - 1) throw new Error(`A route looks like engine/model[@quant], got "${text}".`);
  const rest = text.slice(slash + 1);
  const at = rest.lastIndexOf("@");
  return { engine: text.slice(0, slash), model: at > 0 ? rest.slice(0, at) : rest, ...(at > 0 ? { quant: rest.slice(at + 1) } : {}) };
}

const median = (values: number[]): number => {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};

export function scoreRoutes(records: readonly FinishedTask[], minSamples: number): RouteScore[] {
  const groups = new Map<string, FinishedTask[]>();
  for (const r of records) {
    const key = routeKey(r.route);
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const out: RouteScore[] = [];
  for (const group of groups.values()) {
    if (group.length < minSamples) continue;
    const passed = group.filter((r) => r.passed && r.secondsToPass !== null);
    const passRate = passed.length / group.length;
    const med = passed.length ? median(passed.map((r) => r.secondsToPass!)) : null;
    out.push({ route: group[0]!.route, samples: group.length, passRate, medianSeconds: med, score: med === null ? null : med / passRate, tokens: Math.round(group.reduce((a, r) => a + r.tokens, 0) / group.length) });
  }
  return out.sort((a, b) => (a.score ?? Infinity) - (b.score ?? Infinity) || a.tokens - b.tokens || routeKey(a.route).localeCompare(routeKey(b.route)));
}

const fmt = (n: number): string => `${Number(n.toFixed(1))} s`;
const pinRank = (pin: Pin, taskKind: string, repo: string): number => {
  if (pin.taskKind !== undefined && pin.taskKind !== taskKind) return -1;
  if (pin.repo !== undefined && pin.repo !== repo) return -1;
  return (pin.repo !== undefined ? 2 : 0) + (pin.taskKind !== undefined ? 1 : 0);
};

export function chooseRoute(input: {
  taskKind: string;
  repo: string;
  history: readonly FinishedTask[];
  pins: readonly Pin[];
  override?: Route;
  candidates?: readonly Route[];
  minSamples?: number;
}): RouteChoice {
  const minSamples = input.minSamples ?? MIN_FINISHED_SAMPLES;
  if (input.override) return { route: input.override, source: "override", reason: `You chose ${routeKey(input.override)} for this task; nothing was measured against it.`, ranking: [] };
  const pinned = input.pins.map((pin) => ({ pin, rank: pinRank(pin, input.taskKind, input.repo) })).filter((p) => p.rank >= 0).sort((a, b) => b.rank - a.rank)[0];
  if (pinned) {
    const scope = pinned.pin.repo !== undefined && pinned.pin.taskKind !== undefined ? `${pinned.pin.taskKind} on ${pinned.pin.repo}` : pinned.pin.repo !== undefined ? `repository ${pinned.pin.repo}` : pinned.pin.taskKind !== undefined ? `${pinned.pin.taskKind} tasks` : "all tasks";
    return { route: pinned.pin.route, source: "pin", reason: `Pinned by you for ${scope}: ${routeKey(pinned.pin.route)}. Learning does not change a pin.`, ranking: [] };
  }
  const allowed = (r: FinishedTask) => !input.candidates || input.candidates.some((c) => routeKey(c) === routeKey(r.route));
  const kind = input.history.filter((r) => r.taskKind === input.taskKind && allowed(r));
  const tiers: Array<{ source: RouteSource; records: FinishedTask[]; min: number; label: string }> = [
    { source: "finished-repo", records: kind.filter((r) => r.source === "finished" && r.repo === input.repo), min: minSamples, label: `finished ${input.taskKind} tasks on this repository` },
    { source: "finished-kind", records: kind.filter((r) => r.source === "finished"), min: minSamples, label: `finished ${input.taskKind} tasks on your repositories` },
    { source: "shootout", records: kind.filter((r) => r.source === "shootout"), min: 1, label: `the ${input.taskKind} shoot-out (no finished work to go on yet)` },
  ];
  for (const tier of tiers) {
    const ranking = scoreRoutes(tier.records, tier.min).filter((s) => s.score !== null);
    const best = ranking[0];
    if (!best) continue;
    const next = ranking[1];
    const reason = `Chose ${routeKey(best.route)} from ${tier.label}: median ${fmt(best.medianSeconds!)} to passing tests over ${best.samples} runs, passing ${Math.round(best.passRate * best.samples)} of ${best.samples}.` + (next ? ` Next best ${routeKey(next.route)}: ${fmt(next.medianSeconds!)}, ${Math.round(next.passRate * next.samples)} of ${next.samples} passed.` : " It is the only measured route.");
    return { route: best.route, source: tier.source, reason, ranking };
  }
  return { route: null, source: "none", reason: `No measured route for ${input.taskKind} yet. Run \`orvlet eval --shootout --route-learn\` on this repository, record finished tasks with \`orvlet route record\`, or pin a route with \`orvlet route pin\`.`, ranking: [] };
}

/** The shoot-out task ids (specs/coding-shootout.md); anything else is `other`. */
export type FinishedWorkTaskKind = "fix-bug" | "add-feature" | "refactor" | "write-tests" | "diagnose-build" | "other";

export interface FinishedWorkTurn {
  kind: FinishedWorkTaskKind;
  repo: string;
  route: Route;
  startedAt: number;
  testRuns: number;
  lastTestPassed: boolean | undefined;
  /** Seconds from the turn start to the last passing test run, when the final run passed. */
  passedAfterSeconds: number | undefined;
}
