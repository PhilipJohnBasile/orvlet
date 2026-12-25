// Judges, scores and proposals in the evaluation results database (specs/post-run-model-scorers.md,
// specs/failure-cohort-proposals.md). The evaluation service is the only writer.
import {
  evaluationScorerInputSchema,
  type EvaluationScore,
  type EvaluationScorer,
  type ImprovementProposal,
} from "@orvlet/shared/evaluation-insights";
import type { Database } from "./evaluationResultsRepo.js";

interface ScorerRow {
  scorer_id: string;
  workspace_key: string;
  config_json: string;
  created_at: number;
}

interface ScoreRow {
  run_id: string;
  result_seq: number;
  scorer_id: string;
  scorer_name: string;
  judge_model: string;
  status: string;
  score: number | null;
  scale_min: number;
  scale_max: number;
  passed: number | null;
  reasoning: string | null;
  error: string | null;
  scored_at: number;
  hard_failures: string | null;
}

interface ProposalRow {
  proposal_id: string;
  workspace_key: string;
  cohort_key: string;
  signature: string;
  kind: string;
  title: string;
  rationale: string;
  change_text: string;
  evidence_json: string;
  model: string;
  status: string;
  created_at: number;
  decided_at: number | null;
}

function toScorer(row: ScorerRow): EvaluationScorer | null {
  try {
    const config = evaluationScorerInputSchema.parse(JSON.parse(row.config_json));
    return { ...config, id: row.scorer_id, workspaceKey: row.workspace_key, createdAt: row.created_at };
  } catch {
    return null;
  }
}

export function listScorers(db: Database, workspaceKey: string): EvaluationScorer[] {
  const rows = db
    .prepare("SELECT * FROM evaluation_scorers WHERE workspace_key = ? ORDER BY created_at, scorer_id")
    .all(workspaceKey) as unknown as ScorerRow[];
  return rows.map(toScorer).filter((scorer): scorer is EvaluationScorer => scorer !== null);
}

export function getScorer(db: Database, scorerId: string): EvaluationScorer | null {
  const row = db.prepare("SELECT * FROM evaluation_scorers WHERE scorer_id = ?").get(scorerId) as ScorerRow | undefined;
  return row ? toScorer(row) : null;
}

export function upsertScorer(db: Database, scorer: EvaluationScorer): void {
  const { id, workspaceKey, createdAt, ...config } = scorer;
  db.prepare(
    `INSERT INTO evaluation_scorers (scorer_id, workspace_key, name, config_json, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(scorer_id) DO UPDATE SET name = excluded.name, config_json = excluded.config_json`,
  ).run(id, workspaceKey, config.name, JSON.stringify(config), createdAt);
}

export function deleteScorer(db: Database, scorerId: string): void {
  db.prepare("DELETE FROM evaluation_scorers WHERE scorer_id = ?").run(scorerId);
}

export function saveScore(db: Database, score: EvaluationScore): void {
  db.prepare(
    `INSERT INTO evaluation_scores (
       run_id, result_seq, scorer_id, scorer_name, judge_model, status, score, scale_min, scale_max,
       passed, reasoning, error, scored_at, hard_failures)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(run_id, result_seq, scorer_id) DO UPDATE SET
       scorer_name = excluded.scorer_name, judge_model = excluded.judge_model, status = excluded.status,
       score = excluded.score, scale_min = excluded.scale_min, scale_max = excluded.scale_max,
       passed = excluded.passed, reasoning = excluded.reasoning, error = excluded.error,
       scored_at = excluded.scored_at, hard_failures = excluded.hard_failures`,
  ).run(
    score.runId,
    score.resultSeq,
    score.scorerId,
    score.scorerName,
    score.judgeModel,
    score.status,
    score.score,
    score.scaleMin,
    score.scaleMax,
    score.passed === null ? null : score.passed ? 1 : 0,
    score.reasoning,
    score.error,
    score.scoredAt,
    score.hardFailures && score.hardFailures.length > 0 ? JSON.stringify(score.hardFailures) : null,
  );
}

function parseHardFailures(text: string): string[] {
  try {
    const value = JSON.parse(text) as unknown;
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

export function listScores(db: Database, runId: string): EvaluationScore[] {
  const rows = db
    .prepare("SELECT * FROM evaluation_scores WHERE run_id = ? ORDER BY result_seq, scorer_name")
    .all(runId) as unknown as ScoreRow[];
  return rows.map((row) => ({
    runId: row.run_id,
    resultSeq: row.result_seq,
    scorerId: row.scorer_id,
    scorerName: row.scorer_name,
    judgeModel: row.judge_model,
    status: row.status === "scored" ? "scored" : "error",
    score: row.score,
    scaleMin: row.scale_min,
    scaleMax: row.scale_max,
    passed: row.passed === null ? null : row.passed === 1,
    reasoning: row.reasoning,
    error: row.error,
    scoredAt: row.scored_at,
    ...(row.hard_failures ? { hardFailures: parseHardFailures(row.hard_failures) } : {}),
  }));
}

function toProposal(row: ProposalRow): ImprovementProposal {
  let evidence: ImprovementProposal["evidence"] = [];
  try {
    evidence = JSON.parse(row.evidence_json) as ImprovementProposal["evidence"];
  } catch {
    evidence = [];
  }
  return {
    id: row.proposal_id,
    workspaceKey: row.workspace_key,
    cohortKey: row.cohort_key,
    signature: row.signature,
    kind: (["prompt", "skill", "configuration", "code"].includes(row.kind) ? row.kind : "prompt") as ImprovementProposal["kind"],
    title: row.title,
    rationale: row.rationale,
    change: row.change_text,
    evidence,
    model: row.model,
    status: row.status === "accepted" || row.status === "rejected" ? row.status : "pending_review",
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  };
}

export function insertProposal(db: Database, proposal: ImprovementProposal): void {
  db.prepare(
    `INSERT INTO evaluation_proposals (
       proposal_id, workspace_key, cohort_key, signature, kind, title, rationale, change_text,
       evidence_json, model, status, created_at, decided_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    proposal.id,
    proposal.workspaceKey,
    proposal.cohortKey,
    proposal.signature,
    proposal.kind,
    proposal.title,
    proposal.rationale,
    proposal.change,
    JSON.stringify(proposal.evidence),
    proposal.model,
    proposal.status,
    proposal.createdAt,
    proposal.decidedAt,
  );
}

export function listProposals(db: Database, workspaceKey: string): ImprovementProposal[] {
  const rows = db
    .prepare("SELECT * FROM evaluation_proposals WHERE workspace_key = ? ORDER BY created_at DESC")
    .all(workspaceKey) as unknown as ProposalRow[];
  return rows.map(toProposal);
}

export type ProposalDecision =
  | { ok: true; proposal: ImprovementProposal }
  | { ok: false; reason: "unknown" | "decided"; proposal?: ImprovementProposal };

/** Records a decision on a pending proposal of the workspace; a decided proposal is never changed. */
export function decideProposal(
  db: Database,
  workspaceKey: string,
  proposalId: string,
  status: "accepted" | "rejected",
  decidedAt: number,
): ProposalDecision {
  const changed = db
    .prepare(
      "UPDATE evaluation_proposals SET status = ?, decided_at = ? WHERE proposal_id = ? AND workspace_key = ? AND status = 'pending_review'",
    )
    .run(status, decidedAt, proposalId, workspaceKey);
  const row = db
    .prepare("SELECT * FROM evaluation_proposals WHERE proposal_id = ? AND workspace_key = ?")
    .get(proposalId, workspaceKey) as ProposalRow | undefined;
  if (!row) return { ok: false, reason: "unknown" };
  const proposal = toProposal(row);
  return Number(changed.changes) > 0 ? { ok: true, proposal } : { ok: false, reason: "decided", proposal };
}
