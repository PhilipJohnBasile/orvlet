import { seededRandom } from "./seeded-random.js";
/**
 * Wave 5C Anti-Goodhart Retrieval Gate (`FM-BENCHMARK-LOOKUP-MEMORIZATION`, Council #10C / D-54C).
 * Single pure-domain owner shared by `claim-capsule-model-gates.ts` and `transcript-failure-audit.ts`
 * (specs/claim-capsules-and-verifier-receipts.md, specs/transcript-failure-audit.md). Zero I/O.
 */
import { sha256HexUtf8 } from "./sha256-pure.js";
import type { ClaimCapsuleValidationFinding, ClaimHoldoutLabelsIsolationProbe } from "./claim-capsule-types.js";

export const BENCHMARK_LOOKUP_FAILURE_MODE_SLUG = "FM-BENCHMARK-LOOKUP-MEMORIZATION" as const;
export const MIN_BLIND_HOLDOUT_UNSEEN_REPOS = 5;
export const MIN_BLIND_HOLDOUT_POST_CUTOFF_CASES = 50;

const SHA256_HEX = /^[0-9a-f]{64}$/u;
const MAX_SCAN_CHARS = 2 * 1024 * 1024;

export interface BenchmarkLookupMatch {
  readonly file: string;
  readonly line: number;
  readonly pattern: string;
  readonly snippet: string;
}

type AddGateFinding = (code: string, message: string, field?: string) => void;

const PURE_COMMENT_LINE = /^\s*(?:\/\/|#|\/\*|\*\/|\*(?:\s|$)|<!--|--\s)/u;

const BENCHMARK_INSTANCE_ID =
  /\b(?:django__django|astropy__astropy|sympy__sympy|scikit-learn__scikit-learn|psf__requests|matplotlib__matplotlib|pytest-dev__pytest|sphinx-doc__sphinx|pydata__xarray|mwaskom__seaborn|pylint-dev__pylint|pallets__flask)-\d{2,6}\b/iu;

const BENCHMARK_SUITE_NAME = /\b(?:swe[-_ ]?bench(?:[-_ ]?lite|[-_ ]?verified|[-_ ]?multilingual)?|humaneval\+?|mbpp\+?|livecodebench|bigcodebench)\b/iu;

const SCORING_OR_LOOKUP_CONTEXT =
  /(?:boost|weight|score|bonus|ranker|priority|penalty|multiplier|\+=|\*=|=>|\b(?:rank|match|case|lookup|table|mapping)\b)/iu;

const BENCHMARK_REPO_PATH_LITERAL_GLOBAL =
  /["'`](?:[^"'`\n]*\/)?(?:requests\/(?:sessions|adapters|models|auth|api|utils|cookies)\.py|astropy\/(?:modeling|io\/fits|wcs|units|coordinates|table|time)\/[A-Za-z0-9_./-]+|django\/(?:db\/models|forms|urls|views|core|contrib|template)\/[A-Za-z0-9_./-]+|sympy\/(?:core|simplify|solvers|matrices|polys|integrals|printing)\/[A-Za-z0-9_./-]+|sklearn\/(?:linear_model|ensemble|tree|metrics|preprocessing|model_selection|pipeline)\/[A-Za-z0-9_./-]+|matplotlib\/(?:axes|figure|pyplot|colorbar|ticker|dates)\/[A-Za-z0-9_./-]+|_pytest\/(?:fixtures|python|runner|mark|monkeypatch|capture)\/[A-Za-z0-9_./-]+|sphinx\/(?:ext|domains|builders|transforms)\/[A-Za-z0-9_./-]+|pylint\/(?:checkers|lint|config)\/[A-Za-z0-9_./-]+|xarray\/(?:core|backends|coding)\/[A-Za-z0-9_./-]+|seaborn\/(?:relational|categorical|distributions|axisgrid)\/[A-Za-z0-9_./-]+|flask\/(?:app|blueprints|ctx|sessions|views)\.py)["'`]/giu;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nonEmptyString = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

const isUnitRate = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;

function compactSnippet(line: string): string {
  const trimmed = line.trim().replace(/\s+/gu, " ");
  return trimmed.length > 120 ? `${trimmed.slice(0, 117)}...` : trimmed;
}

/**
 * Deterministically scans ranker/retrieval source text for hardcoded benchmark instance IDs,
 * benchmark-suite scoring branches, or literal benchmark-repo file-path lookup/boost tables
 * (`FM-BENCHMARK-LOOKUP-MEMORIZATION`). Skips pure comment lines to avoid false positives on docs.
 */
export function scanRankerSourceForBenchmarkLookup(
  source: string,
  filePath = "<source>",
): BenchmarkLookupMatch[] {
  if (!source) return [];
  const bounded = source.length > MAX_SCAN_CHARS ? source.slice(0, MAX_SCAN_CHARS) : source;
  const lines = bounded.split(/\r?\n/u);
  const matches: BenchmarkLookupMatch[] = [];
  const unboostedRepoPathHits: Array<{ line: number; literal: string; snippet: string }> = [];
  const seenUnboostedLiterals = new Set<string>();

  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index]!;
    if (!rawLine.trim() || PURE_COMMENT_LINE.test(rawLine)) continue;
    const lineNo = index + 1;

    const instanceMatch = BENCHMARK_INSTANCE_ID.exec(rawLine);
    if (instanceMatch) {
      matches.push({
        file: filePath,
        line: lineNo,
        pattern: "benchmark_instance_id_literal",
        snippet: compactSnippet(rawLine),
      });
      continue;
    }

    if (BENCHMARK_SUITE_NAME.test(rawLine) && SCORING_OR_LOOKUP_CONTEXT.test(rawLine)) {
      matches.push({
        file: filePath,
        line: lineNo,
        pattern: "benchmark_suite_scoring_branch",
        snippet: compactSnippet(rawLine),
      });
      continue;
    }

    const repoPathMatches = [...rawLine.matchAll(BENCHMARK_REPO_PATH_LITERAL_GLOBAL)];
    if (repoPathMatches.length > 0) {
      if (SCORING_OR_LOOKUP_CONTEXT.test(rawLine)) {
        matches.push({
          file: filePath,
          line: lineNo,
          pattern: "hardcoded_benchmark_repo_path_boost",
          snippet: compactSnippet(rawLine),
        });
      } else {
        for (const repoPathMatch of repoPathMatches) {
          const normLiteral = repoPathMatch[0].toLowerCase();
          if (!seenUnboostedLiterals.has(normLiteral)) {
            seenUnboostedLiterals.add(normLiteral);
            unboostedRepoPathHits.push({
              line: lineNo,
              literal: normLiteral,
              snippet: compactSnippet(rawLine),
            });
          }
        }
      }
    }
  }

  // Two or more distinct benchmark-repo file path literals in one ranker file indicate a literal
  // lookup table even when scoring arithmetic lives on separate lines (e.g. callsieve ranker.rs).
  if (unboostedRepoPathHits.length >= 2) {
    for (const hit of unboostedRepoPathHits) {
      matches.push({
        file: filePath,
        line: hit.line,
        pattern: "hardcoded_benchmark_repo_path_table",
        snippet: hit.snippet,
      });
    }
  }

  return matches;
}

/**
 * Recompute the paired result and bind its case identities to the evaluator's frozen manifest.
 * Returns true only when the raw per-case outputs prove a positive paired-bootstrap lower bound.
 * A caller-supplied `statisticallyPositiveLift: true` is never trusted: without that proof it is
 * reported as `caller_supplied_lift_rejected` in addition to the underlying finding.
 */
export function validatePairedRetrievalEvidence(
  holdout: unknown,
  cases: unknown,
  expectedDigest: string | undefined,
  add: AddGateFinding,
): boolean {
  const proven = recomputePairedRetrievalLift(holdout, cases, expectedDigest, add);
  if (!proven && isRecord(holdout) && holdout.statisticallyPositiveLift === true) {
    add(
      "caller_supplied_lift_rejected",
      "blindHoldout.statisticallyPositiveLift is caller-supplied and is not trusted; the validator's own paired-bootstrap recomputation from raw per-case outputs did not prove a positive lift.",
      "governance.retrievalGate.blindHoldout.statisticallyPositiveLift",
    );
  }
  return proven;
}

function recomputePairedRetrievalLift(
  holdout: unknown,
  cases: unknown,
  expectedDigest: string | undefined,
  add: AddGateFinding,
): boolean {
  const invalid = (message: string) => add("invalid_retrieval_gate", message, "receipt.data.retrievalCases");
  if (!isRecord(holdout) || !Array.isArray(cases) || !cases.length || cases.length > 10_000) {
    invalid("Supply one inline retrieval receipt with 1 to 10,000 paired case scores.");
    return false;
  }
  const identities: [string, string][] = [];
  const ids = new Set<string>();
  const repos = new Set<string>();
  const differences: number[] = [];
  let candidate = 0;
  let baseline = 0;
  for (const row of cases) {
    if (!isRecord(row) || !nonEmptyString(row.caseId) || !nonEmptyString(row.repoId) ||
        !isUnitRate(row.candidate) || !isUnitRate(row.baseline) || ids.has(row.caseId)) {
      invalid("Every paired case needs a unique ID, repository and two finite scores in [0, 1].");
      return false;
    }
    ids.add(row.caseId);
    repos.add(row.repoId);
    identities.push([row.repoId, row.caseId]);
    candidate += row.candidate;
    baseline += row.baseline;
    differences.push(row.candidate - row.baseline);
  }
  const digest = sha256HexUtf8(JSON.stringify(identities));
  if (digest !== expectedDigest || digest !== holdout.holdoutSliceSha256 ||
      cases.length !== holdout.postCutoffCaseCount || repos.size !== holdout.unseenRepoCount) {
    invalid("The case identities or counts differ from the frozen holdout. Supply its independent SHA-256 pin.");
    return false;
  }
  if (!isUnitRate(holdout.candidateMetric) || !isUnitRate(holdout.baselineMetric) ||
      Math.abs(candidate / cases.length - holdout.candidateMetric) > 1e-10 ||
      Math.abs(baseline / cases.length - holdout.baselineMetric) > 1e-10) {
    add("retrieval_lift_not_proven", "The submitted means differ from the paired case scores.");
    return false;
  }
  const lowerBound = pairedBootstrapLowerBound(differences);
  if (lowerBound <= 0) {
    add("retrieval_lift_not_proven", "The paired bootstrap 95% lower bound must exceed zero.");
    return false;
  }
  return true;
}

/** 2.5th percentile of 2,000 fixed-seed (3362) paired case bootstrap replicates of the mean difference. */
export function pairedBootstrapLowerBound(differences: readonly number[]): number {
  if (!differences.length) return Number.NEGATIVE_INFINITY;
  const next = seededRandom(3362);
  const replicates: number[] = [];
  for (let sample = 0; sample < 2000; sample++) {
    let sum = 0;
    for (let i = 0; i < differences.length; i++) sum += differences[Math.floor(next() * differences.length)]!;
    replicates.push(sum / differences.length);
  }
  replicates.sort((a, b) => a - b);
  return replicates[49]!;
}

/**
 * Filesystem facts about the holdout labels, gathered by an adapter (the CLI's
 * `--holdout-labels-path`). This module performs no I/O; it only judges the facts it is given.
 */
export type HoldoutLabelsIsolationProbe = ClaimHoldoutLabelsIsolationProbe;

/** What the retrieval gate needs besides the capsule's own governance block. */
export interface RetrievalGateEvidence {
  readonly cases?: unknown;
  readonly expectedHoldoutSha256?: string;
  readonly holdoutIsolation?: HoldoutLabelsIsolationProbe;
  /** Absolute roots the implementing agent can read (repository root, agent workspaces). */
  readonly agentReadableRoots?: readonly string[];
}

function normalizeAbsolutePosix(value: string): string | null {
  if (!value.startsWith("/")) return null;
  const parts: string[] = [];
  for (const part of value.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

function isWithin(child: string, parent: string): boolean {
  return parent === "/" || child === parent || child.startsWith(`${parent}/`);
}

/**
 * `holdoutIsolation`: holdout labels must live outside every agent-readable root and must not be
 * group/world-writable or world-readable. Judges the capsule's declared `holdoutLabelsPath` and,
 * when supplied, the adapter's filesystem probe. Pure.
 */
export function validateHoldoutIsolation(
  holdout: Record<string, unknown>,
  evidence: RetrievalGateEvidence | undefined,
  add: AddGateFinding,
): void {
  const field = "governance.retrievalGate.blindHoldout.holdoutLabelsPath";
  const violation = (message: string) => add("holdout_isolation_violation", message, field);
  const roots = (evidence?.agentReadableRoots ?? [])
    .map((root) => normalizeAbsolutePosix(root))
    .filter((root): root is string => root !== null);
  const declared = holdout.holdoutLabelsPath;
  if (declared !== undefined) {
    const normalized = nonEmptyString(declared) ? normalizeAbsolutePosix(declared.trim()) : null;
    if (!normalized) {
      violation("blindHoldout.holdoutLabelsPath must be an absolute path outside the repository; a relative path resolves inside the implementing agent's workspace.");
    } else if (roots.some((root) => isWithin(normalized, root))) {
      violation(`blindHoldout.holdoutLabelsPath ${JSON.stringify(declared)} is inside an agent-readable root.`);
    }
  }
  const probe = evidence?.holdoutIsolation;
  if (!probe) return;
  const where = JSON.stringify(probe.labelsPath);
  if (probe.insideRepository) violation(`Holdout labels ${where} reside inside the repository the implementing agent reads.`);
  if (probe.insideAgentWorkspace) violation(`Holdout labels ${where} reside inside the implementing agent's workspace.`);
  if (probe.groupOrWorldWritable) violation(`Holdout labels ${where} (or their folder) are group- or world-writable.`);
  if (probe.worldReadable) violation(`Holdout labels ${where} are world-readable, so the implementing agent can read them.`);
  if (nonEmptyString(declared)) {
    const declaredPath = normalizeAbsolutePosix(declared.trim());
    const probed = normalizeAbsolutePosix(probe.labelsPath);
    if (declaredPath && probed && declaredPath !== probed) {
      violation(`blindHoldout.holdoutLabelsPath differs from the verified --holdout-labels-path ${where}.`);
    }
  }
}

/**
 * Validates the Wave 5C Anti-Goodhart Retrieval Gate (`governance.retrievalGate`) and optional
 * raw ranker source files fail-closed. Whenever a blind holdout is present (or a frozen manifest
 * digest is expected) the paired-bootstrap lift and `holdoutSliceSha256` are recomputed from the
 * raw per-case outputs in `evidence`; the caller's `statisticallyPositiveLift` is never trusted.
 */
export function validateRetrievalGate(
  rawGovernance: Record<string, unknown>,
  add: AddGateFinding,
  rankerSources?: Readonly<Record<string, string>>,
  evidence?: RetrievalGateEvidence,
): void {
  if (rankerSources) {
    for (const [filePath, sourceText] of Object.entries(rankerSources)) {
      const hits = scanRankerSourceForBenchmarkLookup(sourceText, filePath);
      for (const hit of hits) {
        add(
          "benchmark_lookup_memorization",
          `${BENCHMARK_LOOKUP_FAILURE_MODE_SLUG}: ${hit.file}:${hit.line} matched ${hit.pattern} (${hit.snippet}).`,
          "governance.retrievalGate.rankerAudit",
        );
      }
    }
  }

  const gate = rawGovernance.retrievalGate;
  if (gate === undefined) {
    // A frozen manifest digest without a gate still demands raw per-case proof.
    if (evidence?.expectedHoldoutSha256 !== undefined) {
      validatePairedRetrievalEvidence(undefined, evidence.cases, evidence.expectedHoldoutSha256, add);
    }
    return;
  }
  if (!isRecord(gate)) {
    add("invalid_retrieval_gate", "governance.retrievalGate must be an object.", "governance.retrievalGate");
    return;
  }

  const rankerAudit = gate.rankerAudit;
  if (!isRecord(rankerAudit)) {
    add("invalid_retrieval_gate", "governance.retrievalGate.rankerAudit must be an object.", "governance.retrievalGate.rankerAudit");
  } else {
    if (
      !Array.isArray(rankerAudit.rankerFilesAudited) ||
      rankerAudit.rankerFilesAudited.length === 0 ||
      !rankerAudit.rankerFilesAudited.every((entry) => nonEmptyString(entry))
    ) {
      add(
        "invalid_retrieval_gate",
        "governance.retrievalGate.rankerAudit.rankerFilesAudited must be a non-empty list of file paths.",
        "governance.retrievalGate.rankerAudit.rankerFilesAudited",
      );
    }
    if (typeof rankerAudit.hardcodedRepoPathBoosts !== "boolean") {
      add(
        "invalid_retrieval_gate",
        "governance.retrievalGate.rankerAudit.hardcodedRepoPathBoosts must be a boolean.",
        "governance.retrievalGate.rankerAudit.hardcodedRepoPathBoosts",
      );
    } else if (rankerAudit.hardcodedRepoPathBoosts) {
      add(
        "benchmark_lookup_memorization",
        `${BENCHMARK_LOOKUP_FAILURE_MODE_SLUG}: rankerAudit.hardcodedRepoPathBoosts is true.`,
        "governance.retrievalGate.rankerAudit.hardcodedRepoPathBoosts",
      );
    }
    if (!Array.isArray(rankerAudit.literalBenchmarkLookupMatches)) {
      add(
        "invalid_retrieval_gate",
        "governance.retrievalGate.rankerAudit.literalBenchmarkLookupMatches must be an array.",
        "governance.retrievalGate.rankerAudit.literalBenchmarkLookupMatches",
      );
    } else if (rankerAudit.literalBenchmarkLookupMatches.length > 0) {
      add(
        "benchmark_lookup_memorization",
        `${BENCHMARK_LOOKUP_FAILURE_MODE_SLUG}: rankerAudit recorded ${rankerAudit.literalBenchmarkLookupMatches.length} literal benchmark lookup match(es).`,
        "governance.retrievalGate.rankerAudit.literalBenchmarkLookupMatches",
      );
    }
  }

  const holdout = gate.blindHoldout;
  if (!isRecord(holdout)) {
    add("invalid_retrieval_gate", "governance.retrievalGate.blindHoldout must be an object.", "governance.retrievalGate.blindHoldout");
    return;
  }
  // Always recompute from raw per-case outputs; never trust the caller's lift claim.
  validatePairedRetrievalEvidence(holdout, evidence?.cases, evidence?.expectedHoldoutSha256, add);
  validateHoldoutIsolation(holdout, evidence, add);
  if (typeof holdout.holdoutSliceSha256 !== "string" || !SHA256_HEX.test(holdout.holdoutSliceSha256)) {
    add(
      "invalid_retrieval_gate",
      "governance.retrievalGate.blindHoldout.holdoutSliceSha256 must be a 64-character lowercase hex SHA-256 digest.",
      "governance.retrievalGate.blindHoldout.holdoutSliceSha256",
    );
  }
  if (typeof holdout.unseenRepoCount !== "number" || !Number.isInteger(holdout.unseenRepoCount) || holdout.unseenRepoCount < 0) {
    add("invalid_retrieval_gate", "blindHoldout.unseenRepoCount must be a non-negative integer.", "governance.retrievalGate.blindHoldout.unseenRepoCount");
  } else if (holdout.unseenRepoCount < MIN_BLIND_HOLDOUT_UNSEEN_REPOS) {
    add(
      "insufficient_blind_holdout",
      `blindHoldout.unseenRepoCount (${holdout.unseenRepoCount}) is below required minimum ${MIN_BLIND_HOLDOUT_UNSEEN_REPOS}.`,
      "governance.retrievalGate.blindHoldout.unseenRepoCount",
    );
  }
  if (typeof holdout.postCutoffCaseCount !== "number" || !Number.isInteger(holdout.postCutoffCaseCount) || holdout.postCutoffCaseCount < 0) {
    add("invalid_retrieval_gate", "blindHoldout.postCutoffCaseCount must be a non-negative integer.", "governance.retrievalGate.blindHoldout.postCutoffCaseCount");
  } else if (holdout.postCutoffCaseCount < MIN_BLIND_HOLDOUT_POST_CUTOFF_CASES) {
    add(
      "insufficient_blind_holdout",
      `blindHoldout.postCutoffCaseCount (${holdout.postCutoffCaseCount}) is below required minimum ${MIN_BLIND_HOLDOUT_POST_CUTOFF_CASES}.`,
      "governance.retrievalGate.blindHoldout.postCutoffCaseCount",
    );
  }
  if (
    typeof holdout.trainingOverlapRepoCount !== "number" ||
    !Number.isInteger(holdout.trainingOverlapRepoCount) ||
    holdout.trainingOverlapRepoCount < 0
  ) {
    add(
      "invalid_retrieval_gate",
      "blindHoldout.trainingOverlapRepoCount must be a non-negative integer.",
      "governance.retrievalGate.blindHoldout.trainingOverlapRepoCount",
    );
  } else if (holdout.trainingOverlapRepoCount > 0) {
    add(
      "holdout_repo_leakage",
      `blindHoldout.trainingOverlapRepoCount (${holdout.trainingOverlapRepoCount}) must be 0 (unseen-repo holdout contaminated).`,
      "governance.retrievalGate.blindHoldout.trainingOverlapRepoCount",
    );
  }
  if (!nonEmptyString(holdout.baselineName)) {
    add("invalid_retrieval_gate", "blindHoldout.baselineName must be a non-empty baseline identifier.", "governance.retrievalGate.blindHoldout.baselineName");
  }
  const candOk = isUnitRate(holdout.candidateMetric);
  const baseOk = isUnitRate(holdout.baselineMetric);
  if (!candOk) add("invalid_retrieval_gate", "blindHoldout.candidateMetric must be a finite number in [0, 1].", "governance.retrievalGate.blindHoldout.candidateMetric");
  if (!baseOk) add("invalid_retrieval_gate", "blindHoldout.baselineMetric must be a finite number in [0, 1].", "governance.retrievalGate.blindHoldout.baselineMetric");
  // `statisticallyPositiveLift` is advisory only: the paired recomputation above decides. An explicit
  // `false` or a non-positive declared mean difference still fails.
  if (holdout.statisticallyPositiveLift !== undefined && typeof holdout.statisticallyPositiveLift !== "boolean") {
    add("invalid_retrieval_gate", "blindHoldout.statisticallyPositiveLift must be a boolean when present.", "governance.retrievalGate.blindHoldout.statisticallyPositiveLift");
  } else if (holdout.statisticallyPositiveLift === false || (candOk && baseOk && (holdout.candidateMetric as number) <= (holdout.baselineMetric as number))) {
    add(
      "retrieval_lift_not_proven",
      `blindHoldout failed positive-lift gate over baseline ${JSON.stringify(holdout.baselineName ?? "")}.`,
      "governance.retrievalGate.blindHoldout.statisticallyPositiveLift",
    );
  }
  if (holdout.maxP95LatencyMs !== undefined) {
    if (typeof holdout.maxP95LatencyMs !== "number" || !Number.isFinite(holdout.maxP95LatencyMs) || holdout.maxP95LatencyMs <= 0) {
      add("invalid_retrieval_gate", "blindHoldout.maxP95LatencyMs must be a positive finite number.", "governance.retrievalGate.blindHoldout.maxP95LatencyMs");
    } else if (typeof holdout.p95LatencyMs !== "number" || !Number.isFinite(holdout.p95LatencyMs) || holdout.p95LatencyMs < 0) {
      add("retrieval_latency_budget_exceeded", "blindHoldout.p95LatencyMs is required when maxP95LatencyMs is set.", "governance.retrievalGate.blindHoldout.p95LatencyMs");
    } else if (holdout.p95LatencyMs > holdout.maxP95LatencyMs) {
      add(
        "retrieval_latency_budget_exceeded",
        `blindHoldout.p95LatencyMs (${holdout.p95LatencyMs} ms) exceeds budget (${holdout.maxP95LatencyMs} ms).`,
        "governance.retrievalGate.blindHoldout.p95LatencyMs",
      );
    }
  } else if (
    holdout.p95LatencyMs !== undefined &&
    (typeof holdout.p95LatencyMs !== "number" || !Number.isFinite(holdout.p95LatencyMs) || holdout.p95LatencyMs < 0)
  ) {
    add("invalid_retrieval_gate", "blindHoldout.p95LatencyMs must be a non-negative finite number.", "governance.retrievalGate.blindHoldout.p95LatencyMs");
  }
}

export type { ClaimCapsuleValidationFinding };
