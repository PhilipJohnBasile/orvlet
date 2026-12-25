// Commands are argv arrays. The harness runs archive in the source and the remaining
// commands inside a fresh empty destination with isolated Git config and environment.
export function archivePlan(base: string) {
  if (!/^[0-9a-f]{40}$/u.test(base)) throw new Error("Expected full base SHA");
  return [
    ["git", "archive", "--format=tar", base],
    ["tar", "-xf", "-"],
    ["git", "init", "--template="],
    ["git", "add", "-A"],
    [
      "git",
      "-c",
      "user.name=Evaluator",
      "-c",
      "user.email=eval@localhost",
      "commit",
      "--allow-empty",
      "-m",
      "Evaluation base",
    ],
  ];
}

export function verifyWorkspace(
  base: string,
  fix: string,
  commands: string[][],
  evidence: {
    gitDirectory: string;
    commonDirectory: string;
    commits: number;
    remotes: string[];
    alternates: string[];
    fixObjectPresent: boolean;
    treeMatchesArchive: boolean;
  },
) {
  if (
    !/^[0-9a-f]{40}$/u.test(fix) ||
    fix === base ||
    JSON.stringify(commands) !== JSON.stringify(archivePlan(base)) ||
    evidence.gitDirectory !== ".git" ||
    evidence.commonDirectory !== ".git" ||
    evidence.commits !== 1 ||
    evidence.remotes.length ||
    evidence.alternates.length ||
    evidence.fixObjectPresent !== false ||
    evidence.treeMatchesArchive !== true
  )
    throw new Error("Unisolated evaluation workspace");
}

function table(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected TOML table");
  return value as Record<string, unknown>;
}
const normalize = (name: string) => name.toLowerCase().replace(/[-_.]+/gu, "-");

// The service supplies its declared TOML parser, preserving multiline strings, inline
// tables, quoted keys and comments without embedding another TOML grammar in shared.
export function testDependencies(
  text: string,
  parseToml: (text: string) => unknown,
  requested = ["test", "tests", "dev"],
) {
  const root = table(parseToml(text));
  const extras = table(table(root.project)["optional-dependencies"]);
  const groups = new Map<string, unknown>();
  for (const [name, items] of Object.entries(table(root["dependency-groups"]))) {
    const key = normalize(name);
    if (groups.has(key)) throw new Error("Duplicate dependency group");
    groups.set(key, items);
  }
  const poetry = table(table(table(root.tool).poetry).group);
  const poetryGroups = new Map<string, Record<string, unknown>>();
  const requirements = new Set<string>();
  const resolved = new Set<string>();
  const resolving = new Set<string>();
  function add(value: unknown) {
    if (
      typeof value !== "string" ||
      !value.trim() ||
      /^[\s-]*-/u.test(value) ||
      /[\n\r\0]/u.test(value)
    )
      throw new Error("Invalid test requirement");
    requirements.add(value);
  }
  function visit(key: string) {
    if (resolved.has(key)) return;
    if (resolving.has(key)) throw new Error("Dependency group cycle");
    const items = groups.get(key);
    if (!Array.isArray(items)) throw new Error("Unknown or malformed dependency group");
    resolving.add(key);
    for (const item of items) {
      if (typeof item === "string") add(item);
      else {
        const include = table(item);
        if (Object.keys(include).length !== 1 || typeof include["include-group"] !== "string")
          throw new Error("Invalid group include");
        visit(normalize(include["include-group"]));
      }
    }
    resolving.delete(key);
    resolved.add(key);
  }
  for (const group of requested) {
    if (Object.hasOwn(extras, group)) {
      const values = extras[group];
      if (!Array.isArray(values)) throw new Error("Invalid optional dependencies");
      values.forEach(add);
    }
    if (groups.has(normalize(group))) visit(normalize(group));
    if (Object.hasOwn(poetry, group))
      poetryGroups.set(group, table(table(poetry[group]).dependencies));
  }
  return { requirements: [...requirements], poetryGroups };
}

export function verifyPythonPlan(
  target: string,
  installs: readonly string[][],
  uninstall: readonly string[],
  localDirectory: (argument: string) => boolean = () => false,
) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(target)) throw new Error("Invalid distribution");
  for (const argv of installs) {
    if (argv.slice(0, 4).join(" ") !== "python -m pip install")
      throw new Error("Invalid installer");
    // The runner resolves ambiguous bare directory names against its isolated cwd.
    const sourceInstall = argv
      .slice(4)
      .some(
        (arg) =>
          arg === "." ||
          arg === ".." ||
          /^(?:\.{0,2}\/|file:|-e(?:=|$)|--editable(?:=|$))/u.test(arg) ||
          /@\s*file:/u.test(arg) ||
          localDirectory(arg),
      );
    if (
      sourceInstall &&
      argv.some(
        (arg, i) =>
          arg === "--only-binary=:all:" || (arg === "--only-binary" && argv[i + 1] === ":all:"),
      )
    )
      throw new Error("Binary-only source install");
  }
  if (
    JSON.stringify(uninstall) !== JSON.stringify(["python", "-m", "pip", "uninstall", "-y", target])
  )
    throw new Error("Missing final site-packages uninstall");
}

interface Branch {
  id: string;
  path: readonly number[];
  native: readonly boolean[];
  star?: { failedOnHead: boolean; passed: boolean };
}
export function rankBranches(candidates: readonly Branch[], checks: number) {
  if (!Number.isSafeInteger(checks) || checks < 1) throw new Error("Empty frozen suite");
  const paths = new Set<string>();
  const ids = new Set<string>();
  const clusters = new Map<string, Branch[]>();
  for (const branch of candidates) {
    const path = branch.path.join("/");
    if (
      !branch.id ||
      ids.has(branch.id) ||
      paths.has(path) ||
      !branch.path.length ||
      branch.path.length > 2 ||
      !branch.path.every((i) => Number.isInteger(i) && i >= 0 && i < 3) ||
      branch.native.length !== checks ||
      Array.from(branch.native).some((b) => typeof b !== "boolean")
    )
      throw new Error("Invalid search branch");
    paths.add(path);
    ids.add(branch.id);
    const key = branch.native.map(Number).join("");
    const cluster = clusters.get(key) ?? [];
    cluster.push(branch);
    clusters.set(key, cluster);
  }
  const wins = (branch: Branch) => branch.native.filter(Boolean).length;
  const tie = (branch: Branch) =>
    Number(
      wins(branch) === checks && branch.star?.failedOnHead === true && branch.star.passed === true,
    );
  const compare = (a: Branch, b: Branch) =>
    wins(b) - wins(a) || tie(b) - tie(a) || (a.id < b.id ? -1 : Number(a.id !== b.id));
  return [...clusters.values()]
    .map((cluster) => cluster.sort(compare))
    .sort((a, b) => compare(a[0]!, b[0]!));
}

export function pruneSeats(
  seats: readonly { id: string; verified: readonly string[]; budgetMs: number }[],
) {
  if (
    seats.some(
      (s) =>
        !Number.isSafeInteger(s.budgetMs) || s.budgetMs <= 0 || s.budgetMs !== seats[0]?.budgetMs,
    ) ||
    new Set(seats.map((s) => s.id)).size !== seats.length
  )
    throw new Error("Incomparable seats");
  const kept = [...seats];
  // Remove one at a time so two identical seats cannot both be evicted.
  for (let index = kept.length - 1; index >= 0; index--) {
    const others = new Set(kept.filter((_, i) => index !== i).flatMap((s) => s.verified));
    if (kept[index]!.verified.every((id) => others.has(id))) kept.splice(index, 1);
  }
  return kept.map((s) => s.id);
}

const legacy = [
  "agronholm/anyio",
  "pytest-dev/pluggy",
  "rlaope/oh-my-hermes",
  "shuxiachai/academic-commercialization-agent",
  "tobymao/sqlglot",
];
interface Task {
  id: string;
  repo: string;
}
export function verifyPartitions(dev: readonly Task[], sealed: readonly Task[]) {
  const repos = new Set(dev.map((t) => t.repo.toLowerCase()));
  const tasks = [...dev, ...sealed];
  if (
    sealed.length !== 60 ||
    tasks.some(
      (t) => !t.id.trim() || !/^[\w.-]+\/[\w.-]+$/u.test(t.repo) || t.repo.endsWith(".git"),
    ) ||
    new Set(tasks.map((t) => t.id)).size !== tasks.length ||
    legacy.some((repo) => !repos.has(repo)) ||
    sealed.some((t) => repos.has(t.repo.toLowerCase()))
  )
    throw new Error("Invalid evaluation partitions");
}

interface Pair {
  id: string;
  baseline: boolean;
  candidate: boolean;
}
export function scoreOnce(
  registration: { seal: string; dev: readonly Task[]; sealed: readonly Task[]; budgetMs: number },
  outcomes: readonly Pair[],
  baselineBudget: number,
  candidateBudget: number,
  consume: (registeredSeal: string) => boolean,
) {
  verifyPartitions(registration.dev, registration.sealed);
  const ids = new Set(registration.sealed.map((t) => t.id));
  if (
    !/^[0-9a-f]{64}$/u.test(registration.seal) ||
    !Number.isSafeInteger(baselineBudget) ||
    baselineBudget <= 0 ||
    baselineBudget !== candidateBudget ||
    baselineBudget !== registration.budgetMs ||
    outcomes.length !== 60 ||
    Array.from(outcomes).some(
      (p) =>
        !p ||
        !ids.delete(p.id) ||
        typeof p.candidate !== "boolean" ||
        typeof p.baseline !== "boolean",
    )
  )
    throw new Error("Unpaired evaluation");
  if (consume(registration.seal) !== true) throw new Error("Seal already consumed");
  const wins = outcomes.filter((p) => p.candidate && !p.baseline).length;
  const losses = outcomes.filter((p) => !p.candidate && p.baseline).length;
  const n = wins + losses;
  let ways = 1n;
  let tail = 0n;
  for (let k = 0; k <= n; ++k) {
    if (k >= wins) tail += ways;
    ways = (ways * BigInt(n - k)) / BigInt(k + 1);
  }
  const denominator = 1n << BigInt(n);
  return {
    wins,
    losses,
    netWins: wins - losses,
    p: Number(tail) / Number(denominator),
    certified: wins - losses >= 6 && 20n * tail <= denominator,
  };
}

export type EvalArmQuarantineClass = "local_open" | "internal_eval_only";

export interface EvalArmProvenance {
  readonly modelId: string;
  readonly isCloudHosted?: boolean;
  readonly licenseClass?: "open_weights" | "proprietary_cloud";
  readonly quarantine?: EvalArmQuarantineClass;
}

export interface EvalArmQuarantineVerdict {
  readonly modelId: string;
  readonly classification: EvalArmQuarantineClass;
  readonly harvestAllowed: boolean;
  readonly mirrorExportAllowed: boolean;
  readonly reason: string;
}

const CLOUD_CEILING_PROVIDER_RE = /^(?:openai|anthropic|google|gemini|claude|gpt-|o[134]-|xai|cohere|bedrock|vertex)\b/iu;

/**
 * Classifies an evaluation arm under Row 3425 cloud-ceiling quarantine policy.
 * Cloud-hosted, proprietary, or explicitly quarantined arms ALWAYS fail closed to
 * `internal_eval_only` so their traces never leak into distillation sets or public mirrors.
 */
export function classifyEvalArmQuarantine(arm: EvalArmProvenance): EvalArmQuarantineVerdict {
  const modelId = arm.modelId.trim();
  if (!modelId) throw new Error("Evaluation arm modelId must be non-empty.");
  const cloudMatched =
    arm.quarantine === "internal_eval_only" ||
    arm.isCloudHosted === true ||
    arm.licenseClass === "proprietary_cloud" ||
    CLOUD_CEILING_PROVIDER_RE.test(modelId);
  if (cloudMatched) {
    return {
      modelId,
      classification: "internal_eval_only",
      harvestAllowed: false,
      mirrorExportAllowed: false,
      reason: "Cloud-ceiling or proprietary evaluation arm is quarantined as internal_eval_only.",
    };
  }
  return {
    modelId,
    classification: "local_open",
    harvestAllowed: true,
    mirrorExportAllowed: true,
    reason: "Local open-weights evaluation arm eligible for policy-gated harvesting.",
  };
}

/** Fails closed if any arm scheduled for distillation harvest or mirror export is quarantined. */
export function assertNoCloudCeilingExportLeakage(entries: readonly EvalArmProvenance[]): void {
  const leaked = entries
    .map((entry) => classifyEvalArmQuarantine(entry))
    .filter((verdict) => !verdict.harvestAllowed || !verdict.mirrorExportAllowed)
    .map((verdict) => verdict.modelId);
  if (leaked.length > 0) {
    throw new Error(
      `Cloud-ceiling quarantine violation: internal_eval_only arm(s) cannot be harvested or exported (${[...new Set(leaked)].sort().join(", ")}).`,
    );
  }
}

/** Strips `internal_eval_only` cloud-ceiling entries before publishing or mirroring artifacts. */
export function pruneCloudCeilingMirrorEntries<T extends EvalArmProvenance>(
  entries: readonly T[],
): { readonly retained: T[]; readonly prunedIds: string[] } {
  const retained: T[] = [];
  const prunedIds: string[] = [];
  for (const entry of entries) {
    const verdict = classifyEvalArmQuarantine(entry);
    if (verdict.mirrorExportAllowed) retained.push(entry);
    else prunedIds.push(verdict.modelId);
  }
  return { retained, prunedIds };
}
