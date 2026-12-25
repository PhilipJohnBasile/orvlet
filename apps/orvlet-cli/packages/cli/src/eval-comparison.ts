import { chmod, cp, lstat, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { EvaluationCaseEntry, EvaluationResult } from "@orvlet/shared/evaluations";

const MAX_SKILL_FILES = 1_000;
const MAX_SKILL_BYTES = 50 * 1024 * 1024;

export interface EvaluationSkillMetadata {
  name: string;
  qualifiedName?: string;
  path: string;
}

export interface EvaluationSkillDiscovery {
  skills: EvaluationSkillMetadata[];
}

export type EvaluationSkillLister = (options: {
  workingDirectory: string;
  env?: NodeJS.ProcessEnv;
  projectConfigPath?: string;
  userConfigPath?: string;
  skipProjectConfig?: boolean;
  skipUserConfig?: boolean;
}) => Promise<EvaluationSkillDiscovery>;

export interface EvaluationSkillSnapshot {
  name: string;
  prepareWorktree(worktree: string): Promise<void>;
  dispose(): Promise<void>;
}

/** Refuse a paired skill run when the selected model does not offer the Skill tool. */
export function evaluationSkillComparisonProfileError(
  models: readonly { id: string; promptProfile?: "full" | "compact" | "minimal" }[],
  cases: readonly { name: string; agentProfile?: string }[] = [],
): string | null {
  const profiledCase = cases.find((entry) => entry.agentProfile !== undefined);
  if (profiledCase) {
    return `--compare-skill does not support the case-specific agentProfile on “${profiledCase.name}” because it can override the prompt profile or restrict the Skill tool. Remove agentProfile from the case and retry.`;
  }
  const unsupported = models.filter((model) => model.promptProfile !== "full");
  if (unsupported.length === 0) return null;
  const profiles = [...new Set(unsupported.map((model) => model.promptProfile ?? "unknown"))].join(", ");
  return `--compare-skill requires the Full prompt profile because Compact and Minimal do not offer the Skill tool (selected profile: ${profiles}). Choose a Full-profile model and retry.`;
}

export async function pinEvaluationFixtures(
  projectRoot: string,
  cases: readonly EvaluationCaseEntry[],
  runGit: (cwd: string, args: readonly string[]) => Promise<{ code: number; stdout: string }>,
): Promise<{ cases: EvaluationCaseEntry[] } | { error: string }> {
  const commits = new Map<string, string>();
  for (const entry of cases) {
    const ref = entry.fixture ?? "HEAD";
    if (commits.has(ref)) continue;
    if (ref.startsWith("-")) return { error: `Invalid fixture ref: ${ref}` };
    const result = await runGit(projectRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    const commit = result.stdout.trim();
    if (result.code !== 0 || !/^[0-9a-f]{40,64}$/u.test(commit)) {
      return { error: `The fixture ${ref} is not a commit of this repository.` };
    }
    commits.set(ref, commit);
  }
  return {
    cases: cases.map((entry) => ({ ...entry, fixture: commits.get(entry.fixture ?? "HEAD")! })),
  };
}

/** Snapshot a local skill and prove Orvlet can discover it before starting evaluation agents. */
export async function createEvaluationSkillSnapshot(options: {
  sourceDirectory: string;
  env?: NodeJS.ProcessEnv;
  projectConfigPath?: string;
  userConfigPath?: string;
  skipProjectConfig?: boolean;
  skipUserConfig?: boolean;
  listSkills: EvaluationSkillLister;
}): Promise<EvaluationSkillSnapshot> {
  const requested = resolve(options.sourceDirectory);
  const requestedInfo = await lstat(requested).catch(() => null);
  if (!requestedInfo?.isDirectory() || requestedInfo.isSymbolicLink()) {
    throw new Error("The comparison skill path must be a real directory.");
  }

  const source = await realpath(requested);
  const sourceInfo = await lstat(source);
  if (!sourceInfo.isDirectory() || sourceInfo.isSymbolicLink()) {
    throw new Error("The comparison skill path must be a real directory.");
  }
  const sourceManifest = join(source, "SKILL.md");
  const manifestInfo = await lstat(sourceManifest).catch(() => null);
  if (!manifestInfo?.isFile() || manifestInfo.isSymbolicLink()) {
    throw new Error("The comparison skill directory must contain a regular SKILL.md file.");
  }

  const temporaryRoot = await mkdtemp(join(tmpdir(), "orvlet-evaluation-skill-"));
  const folderName = basename(source).replace(/[^A-Za-z0-9._-]+/gu, "_").slice(0, 64) || "selected-skill";
  const snapshotDirectory = join(temporaryRoot, folderName);
  let keepSnapshot = false;
  try {
    await validateSkillTree(source);
    await cp(source, snapshotDirectory, {
      recursive: true,
      errorOnExist: true,
      force: false,
      preserveTimestamps: true,
      verbatimSymlinks: true,
    });
    await validateSkillTree(snapshotDirectory);

    const stagingProject = join(temporaryRoot, "project");
    const stagingSkillDirectory = join(stagingProject, ".orvlet", "skills", folderName);
    await mkdir(join(stagingProject, ".orvlet", "skills"), { recursive: true, mode: 0o700 });
    await cp(snapshotDirectory, stagingSkillDirectory, {
      recursive: true,
      errorOnExist: true,
      force: false,
      preserveTimestamps: true,
      verbatimSymlinks: true,
    });
    const discovery = await options.listSkills({
      workingDirectory: stagingProject,
      ...(options.env ? { env: options.env } : {}),
      ...(options.projectConfigPath ? { projectConfigPath: options.projectConfigPath } : {}),
      ...(options.userConfigPath ? { userConfigPath: options.userConfigPath } : {}),
      ...(options.skipProjectConfig !== undefined ? { skipProjectConfig: options.skipProjectConfig } : {}),
      ...(options.skipUserConfig !== undefined ? { skipUserConfig: options.skipUserConfig } : {}),
    });
    const selected = await findSkillAtPath(discovery, join(stagingSkillDirectory, "SKILL.md"));
    if (!selected) {
      throw new Error("The selected skill is not loadable with the current skill settings.");
    }
    keepSnapshot = true;

    return {
      name: selected.name,
      async prepareWorktree(worktree) {
        const root = await realpath(worktree);
        const baseline = await options.listSkills({
          workingDirectory: root,
          ...(options.env ? { env: options.env } : {}),
          ...(options.projectConfigPath ? { projectConfigPath: options.projectConfigPath } : {}),
          ...(options.userConfigPath ? { userConfigPath: options.userConfigPath } : {}),
          ...(options.skipProjectConfig !== undefined ? { skipProjectConfig: options.skipProjectConfig } : {}),
          ...(options.skipUserConfig !== undefined ? { skipUserConfig: options.skipUserConfig } : {}),
        });
        const alreadyPresent = baseline.skills.find(
          (skill) =>
            skill.name === selected.name ||
            (selected.qualifiedName !== undefined && skill.qualifiedName === selected.qualifiedName),
        );
        if (alreadyPresent) {
          throw new Error(
            `The selected skill “${selected.name}” is already available in this fixture's baseline (${alreadyPresent.path}).`,
          );
        }

        const projectDirectory = join(root, ".orvlet");
        const skillsDirectory = join(projectDirectory, "skills");
        await ensureOwnedDirectory(projectDirectory);
        await ensureOwnedDirectory(skillsDirectory);
        const destination = join(skillsDirectory, folderName);
        const destinationInfo = await lstat(destination).catch(() => null);
        if (destinationInfo) {
          throw new Error("The selected skill destination already exists in the treatment worktree.");
        }
        await cp(snapshotDirectory, destination, {
          recursive: true,
          errorOnExist: true,
          force: false,
          preserveTimestamps: true,
          verbatimSymlinks: true,
        });

        const treatment = await options.listSkills({
          workingDirectory: root,
          ...(options.env ? { env: options.env } : {}),
          ...(options.projectConfigPath ? { projectConfigPath: options.projectConfigPath } : {}),
          ...(options.userConfigPath ? { userConfigPath: options.userConfigPath } : {}),
          ...(options.skipProjectConfig !== undefined ? { skipProjectConfig: options.skipProjectConfig } : {}),
          ...(options.skipUserConfig !== undefined ? { skipUserConfig: options.skipUserConfig } : {}),
        });
        const installed = await findSkillAtPath(treatment, join(destination, "SKILL.md"));
        if (!installed || installed.name !== selected.name) {
          throw new Error(
            `The selected skill “${selected.name}” is not discoverable in the treatment configuration.`,
          );
        }
      },
      async dispose() {
        await rm(temporaryRoot, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await rm(temporaryRoot, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  } finally {
    if (!keepSnapshot) await rm(temporaryRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function findSkillAtPath(
  discovery: EvaluationSkillDiscovery,
  path: string,
): Promise<EvaluationSkillMetadata | undefined> {
  const expectedPath = await realpath(path).catch(() => null);
  if (!expectedPath) return undefined;
  for (const skill of discovery.skills) {
    const discoveredPath = await realpath(skill.path).catch(() => null);
    if (discoveredPath === expectedPath) return skill;
  }
  return undefined;
}

async function validateSkillTree(root: string): Promise<void> {
  let fileCount = 0;
  let byteCount = 0;
  const visit = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const path = join(directory, entry.name);
      const info = await lstat(path);
      if (info.isSymbolicLink()) {
        throw new Error(`The comparison skill contains a symbolic link: ${relative(root, path)}.`);
      }
      if (info.isDirectory()) {
        await visit(path);
        continue;
      }
      if (!info.isFile()) {
        throw new Error(`The comparison skill contains an unsupported filesystem entry: ${relative(root, path)}.`);
      }
      fileCount += 1;
      byteCount += info.size;
      if (fileCount > MAX_SKILL_FILES || byteCount > MAX_SKILL_BYTES) {
        throw new Error("The comparison skill exceeds the limit of 1,000 files or 50 MiB.");
      }
    }
  };
  await visit(root);
}

async function ensureOwnedDirectory(path: string): Promise<void> {
  const existing = await lstat(path).catch(() => null);
  if (!existing) {
    await mkdir(path, { mode: 0o700 });
  }
  const current = await lstat(path);
  if (!current.isDirectory() || current.isSymbolicLink()) {
    throw new Error(`Refusing a non-directory or symbolic link at ${path}.`);
  }
}

function formatCost(cost: number | null | undefined): string {
  return cost === null || cost === undefined ? "unpriced" : `$${cost.toFixed(4)}`;
}

function formatSignedCost(cost: number): string {
  const prefix = cost > 0 ? "+" : cost < 0 ? "−" : "";
  return `${prefix}$${Math.abs(cost).toFixed(4)}`;
}

function formatCount(value: number | null | undefined): string {
  return value === null || value === undefined ? "—" : value.toLocaleString("en-US");
}

function oneLine(value: string): string {
  const trimmed = value.replace(/\s+/gu, " ").trim();
  return trimmed.length > 180 ? `${trimmed.slice(0, 177)}...` : trimmed;
}

function resultKey(result: Pick<EvaluationResult, "caseName" | "model">): string {
  return `${result.caseName}\u0000${result.model}`;
}

/** Human-readable paired grader and cost report for the CLI's one-shot comparison mode. */
export function formatEvaluationComparison(options: {
  skillName: string;
  comparisonKind?: "skill" | "plugin";
  sourceHash?: string;
  caseNames: readonly string[];
  models: readonly string[];
  baselineResults: readonly EvaluationResult[];
  treatmentResults: readonly EvaluationResult[];
}): string {
  const baselineByKey = new Map(options.baselineResults.map((result) => [resultKey(result), result]));
  const treatmentByKey = new Map(options.treatmentResults.map((result) => [resultKey(result), result]));
  const kind = options.comparisonKind ?? "skill";
  const rows: string[] = [`${kind === "plugin" ? "Plugin" : "Skill"} comparison: ${options.skillName}`, ...(kind === "plugin" ? [`Source SHA-256: ${options.sourceHash ?? "unknown"}`] : []), ""];
  let comparablePairs = 0;
  let pricedPairs = 0;
  let pairedCostDelta = 0;

  for (const caseName of options.caseNames) {
    for (const model of options.models) {
      const key = `${caseName}\u0000${model}`;
      const baseline = baselineByKey.get(key);
      const treatment = treatmentByKey.get(key);
      if (!baseline && !treatment) continue;
      if (baseline && treatment) comparablePairs += 1;
      const before = baseline?.status ?? "not run";
      const after = treatment?.status ?? "not run";
      rows.push(`${caseName} / ${model}: ${before} → ${after}`);

      const assertionCount = Math.max(baseline?.assertions.length ?? 0, treatment?.assertions.length ?? 0);
      const changedAssertions: string[] = [];
      for (let index = 0; index < assertionCount; index += 1) {
        const beforeAssertion = baseline?.assertions[index];
        const afterAssertion = treatment?.assertions[index];
        const beforeState = beforeAssertion ? (beforeAssertion.passed ? "pass" : "fail") : "not run";
        const afterState = afterAssertion ? (afterAssertion.passed ? "pass" : "fail") : "not run";
        const beforeDetail = beforeAssertion?.detail ?? "";
        const afterDetail = afterAssertion?.detail ?? "";
        if (beforeState === afterState && beforeDetail === afterDetail) continue;
        const description = oneLine(afterAssertion?.description ?? beforeAssertion?.description ?? `Assertion ${index + 1}`);
        const detail = beforeDetail !== afterDetail
          ? ` (${oneLine(beforeDetail || "no detail")} → ${oneLine(afterDetail || "no detail")})`
          : "";
        changedAssertions.push(`${description}: ${beforeState} → ${afterState}${detail}`);
      }
      rows.push(`  Assertions: ${changedAssertions.length > 0 ? changedAssertions.join("; ") : "no grader outcome changed"}`);
      rows.push(
        `  Tokens: ${formatCount(baseline?.totalTokens)} → ${formatCount(treatment?.totalTokens)}; cost: ${formatCost(baseline?.costUsd)} → ${formatCost(treatment?.costUsd)}`,
      );
      if (baseline?.costUsd !== null && baseline?.costUsd !== undefined && treatment?.costUsd !== null && treatment?.costUsd !== undefined) {
        const delta = treatment.costUsd - baseline.costUsd;
        pricedPairs += 1;
        pairedCostDelta += delta;
        rows[rows.length - 1] += ` (Δ ${formatSignedCost(delta)})`;
      } else {
        rows[rows.length - 1] += " (Δ unavailable)";
      }
    }
  }

  const totalPairs = options.caseNames.length * options.models.length;
  const baselineKnownCost = sumPricedCosts(options.baselineResults);
  const treatmentKnownCost = sumPricedCosts(options.treatmentResults);
  const baselinePriced = options.baselineResults.filter((result) => result.costUsd !== null).length;
  const treatmentPriced = options.treatmentResults.filter((result) => result.costUsd !== null).length;
  const baselineCostSummary = baselinePriced > 0 ? formatCost(baselineKnownCost) : "unavailable";
  const treatmentCostSummary = treatmentPriced > 0 ? formatCost(treatmentKnownCost) : "unavailable";
  rows.push(
    "",
    `Paired cases: ${comparablePairs}/${totalPairs}; baseline known cost: ${baselineCostSummary} (${baselinePriced}/${options.baselineResults.length} priced); with-${kind} known cost: ${treatmentCostSummary} (${treatmentPriced}/${options.treatmentResults.length} priced); paired cost delta: ${pricedPairs > 0 ? formatSignedCost(pairedCostDelta) : "unavailable"} (${pricedPairs}/${comparablePairs} priced pairs).`,
    "",
  );
  return rows.join("\n");
}

function sumPricedCosts(results: readonly EvaluationResult[]): number {
  let total = 0;
  for (const result of results) {
    if (result.costUsd !== null) total += result.costUsd;
  }
  return total;
}

function pathIsWithin(root: string, candidate: string): boolean {
  const path = relative(resolve(root), resolve(candidate));
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

export async function createEvaluationWorktreeRoot(storageRoot: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-eval-worktrees-"));
  try {
    if (process.platform !== "win32") await chmod(root, 0o700);
    const canonicalRoot = await realpath(root);
    const canonicalStorageRoot = await realpath(storageRoot).catch(() => resolve(storageRoot));
    if (
      root.split(sep).includes(".orvlet") ||
      canonicalRoot.split(sep).includes(".orvlet") ||
      pathIsWithin(canonicalStorageRoot, canonicalRoot) ||
      pathIsWithin(canonicalRoot, canonicalStorageRoot)
    ) {
      throw new Error("Evaluation worktrees must be outside Orvlet private storage.");
    }
    return root;
  } catch (error) {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}
