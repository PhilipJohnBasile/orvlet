// Parallel sub-query retrieval (specs/knowledge-subquery-retrieval.md). Pure orchestration: the
// caller supplies the search function; nothing here reads files or the network.
import type { KnowledgeSearchResult } from "@orvlet/shared";
import {
  KNOWLEDGE_RISK_BETA,
  selectRiskMinimizing,
  type RiskCandidate,
  type RiskIntent,
} from "./knowledgeRiskSelection.js";
import { knowledgeQueryTerms } from "./knowledgeRanking.js";

export const KNOWLEDGE_SUBQUERY_MAX = 6;
export const KNOWLEDGE_SUBQUERY_CONCURRENCY = 3;
const RRF_K = 60;
const MIN_TERMS = 2;

const SPLIT =
  /\?+|;|\n+|\s+(?:as well as|and also|versus|vs\.?)\s+|(?:,|\s)\s*(?:and\s+)?(?=(?:what|where|how|why|when|who|which)\b)|(?:^|\s)(?:\d+[.)]|[-*•])\s+/iu;

/** Independent sub-queries of a compound question; a single question yields itself. */
export function decomposeQuestion(question: string, max: number = KNOWLEDGE_SUBQUERY_MAX): string[] {
  const whole = question.trim();
  if (!whole) return [];
  const fragments: string[] = [];
  for (const raw of whole.split(SPLIT)) {
    const fragment = raw?.trim().replace(/^(?:and|also|then)\s+/iu, "");
    if (!fragment) continue;
    if (knowledgeQueryTerms(fragment).length < MIN_TERMS && fragments.length > 0) {
      fragments[fragments.length - 1] += ` ${fragment}`;
    } else {
      fragments.push(fragment);
    }
  }
  const seen = new Set<string>();
  const unique = fragments.filter((fragment) => {
    const key = [...knowledgeQueryTerms(fragment)].sort().join(" ");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return unique.length > 1 ? unique.slice(0, Math.max(1, max)) : [whole];
}

export interface MergedKnowledgeResult extends KnowledgeSearchResult {
  foundBy: string[];
}

export interface SubQueryStats {
  subQueries: number;
  searches: number;
  rawResults: number;
  uniqueResults: number;
  redundantResults: number;
}

/** Per-sub-query coverage of the selected passages (row 3018 diagnostics). */
export interface SubQueryCoverage {
  subQuery: string;
  /** Normalized intent weight used by the risk objective. */
  weight: number;
  /** Share of the sub-query's own oracle top-k relevance present in the selection (0..1). */
  coverage: number;
  /** VRisk loss of this sub-query: target minus achieved average relevance. */
  loss: number;
  /** Passages from this sub-query's result list that made the selection. */
  selected: number;
  /** A failed sub-search has no result list and is excluded from the risk objective. */
  failed: boolean;
}

export interface RiskSelectionReport {
  beta: number;
  /** VRisk of the selected set: expected loss of the worst beta fraction of sub-queries. */
  vrisk: number;
  worstServed: string | null;
  coverage: SubQueryCoverage[];
}

export interface SubQueryRetrieval {
  subQueries: string[];
  results: MergedKnowledgeResult[];
  failures: { query: string; error: string }[];
  stats: SubQueryStats;
  /** Present for a multi-intent question that used risk-minimizing selection. */
  risk?: RiskSelectionReport;
}

export type SubQuerySearch = (query: string) => Promise<readonly KnowledgeSearchResult[]>;

export interface RiskSelectionOptions {
  /** Default true for a multi-intent question. False keeps the reciprocal-rank-fusion order. */
  riskSelection?: boolean;
  /** Worst fraction of sub-queries the risk objective protects; default 0.1. */
  riskBeta?: number;
  /** Optional per-sub-query weights in sub-query order; default uniform. */
  intentWeights?: readonly number[];
}

export function passageKey(result: Pick<KnowledgeSearchResult, "collectionId" | "path" | "startLine" | "endLine">): string {
  return `${result.collectionId}\u0000${result.path}\u0000${result.startLine}\u0000${result.endLine}`;
}

/** Normalized rank relevance: the top hit is 1, the next 1/2, and an absent passage 0. */
function rankRelevance(position: number): number {
  return 1 / (position + 1);
}

export async function retrieveWithSubQueries(input: {
  question: string;
  search: SubQuerySearch;
  limit: number;
  concurrency?: number;
  signal?: AbortSignal;
} & RiskSelectionOptions): Promise<SubQueryRetrieval> {
  const subQueries = decomposeQuestion(input.question);
  const bound = Math.max(1, Math.trunc(input.concurrency ?? KNOWLEDGE_SUBQUERY_CONCURRENCY));
  const outcomes: ({ ok: true; hits: readonly KnowledgeSearchResult[] } | { ok: false; error: string } | undefined)[] =
    subQueries.map(() => undefined);
  let next = 0;
  let searches = 0;
  const worker = async (): Promise<void> => {
    while (next < subQueries.length) {
      input.signal?.throwIfAborted();
      const index = next++;
      searches += 1;
      try {
        outcomes[index] = { ok: true, hits: await input.search(subQueries[index]!) };
      } catch (error) {
        if (input.signal?.aborted) throw error;
        outcomes[index] = { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(bound, subQueries.length) }, worker));
  input.signal?.throwIfAborted();

  const failures: SubQueryRetrieval["failures"] = [];
  const merged = new Map<
    string,
    {
      result: KnowledgeSearchResult;
      fused: number;
      foundBy: string[];
      first: number;
      rank: number;
      relevance: Map<number, number>;
    }
  >();
  let rawResults = 0;
  outcomes.forEach((outcome, index) => {
    if (!outcome) return;
    if (!outcome.ok) {
      failures.push({ query: subQueries[index]!, error: outcome.error });
      return;
    }
    outcome.hits.forEach((hit, position) => {
      rawResults += 1;
      const key = passageKey(hit);
      const gain = 1 / (RRF_K + position + 1);
      const known = merged.get(key);
      if (known) {
        known.fused += gain;
        known.foundBy.push(subQueries[index]!);
        known.relevance.set(index, Math.max(known.relevance.get(index) ?? 0, rankRelevance(position)));
      } else {
        merged.set(key, {
          result: hit,
          fused: gain,
          foundBy: [subQueries[index]!],
          first: index,
          rank: position,
          relevance: new Map([[index, rankRelevance(position)]]),
        });
      }
    });
  });
  if (failures.length === subQueries.length) throw new Error(failures[0]!.error);

  const ranked = [...merged.values()].sort((a, b) => b.fused - a.fused || a.first - b.first || a.rank - b.rank);
  const limit = Math.max(1, input.limit);
  const successful = outcomes.filter(
    (outcome): outcome is { ok: true; hits: readonly KnowledgeSearchResult[] } =>
      outcome?.ok === true && outcome.hits.length > 0,
  );
  const useRisk = input.riskSelection !== false && subQueries.length > 1 && successful.length > 1 && ranked.length > 0;
  const beta = Math.min(1, Math.max(Number.EPSILON, input.riskBeta ?? KNOWLEDGE_RISK_BETA));

  let selected = ranked.slice(0, limit);
  let risk: RiskSelectionReport | undefined;
  if (useRisk) {
    const cut = Math.min(limit, ranked.length);
    const weights =
      input.intentWeights && input.intentWeights.length === subQueries.length
        ? input.intentWeights
        : subQueries.map(() => 1);
    const intents: RiskIntent[] = subQueries.map((query, index) => {
      const outcome = outcomes[index];
      const hits = outcome?.ok ? outcome.hits : [];
      // Oracle: the best average relevance this intent could reach from its own list at this cut.
      const target = hits.slice(0, cut).reduce((sum, _hit, position) => sum + rankRelevance(position), 0) / cut;
      const relevance = new Map<string, number>();
      hits.forEach((hit, position) => relevance.set(passageKey(hit), rankRelevance(position)));
      return {
        index,
        query,
        weight: hits.length > 0 ? (weights[index] ?? 1) : 0,
        relevance,
        target,
        failed: !outcome?.ok,
        listed: 0,
      };
    });
    const candidates: RiskCandidate<(typeof ranked)[number]>[] = ranked.map((entry, order) => ({
      key: passageKey(entry.result),
      value: entry,
      fused: entry.fused,
      order,
    }));
    const selection = selectRiskMinimizing(candidates, intents, cut, beta);
    selected = selection.selected.map((entry) => entry.value);
    const coverage: SubQueryCoverage[] = intents.map((intent, index) => {
      const hitKeys = intent.relevance;
      let listed = 0;
      let sum = 0;
      for (const entry of selected) {
        const relevance = hitKeys.get(passageKey(entry.result));
        if (relevance === undefined) continue;
        listed += 1;
        sum += relevance;
      }
      const achieved = sum / cut;
      const loss = intent.failed ? 0 : Math.max(0, intent.target - achieved);
      return {
        subQuery: intent.query,
        weight: selection.weights[index] ?? 0,
        coverage: intent.failed || intent.target <= 0 ? (intent.failed ? 0 : 1) : Math.min(1, achieved / intent.target),
        loss,
        selected: listed,
        failed: intent.failed,
      };
    });
    let worst = -1;
    coverage.forEach((entry, index) => {
      if (entry.failed) return;
      if (
        worst < 0 ||
        entry.loss > coverage[worst]!.loss + 1e-12 ||
        (Math.abs(entry.loss - coverage[worst]!.loss) <= 1e-12 && entry.weight < coverage[worst]!.weight)
      ) {
        worst = index;
      }
    });
    risk = {
      beta,
      vrisk: selection.vrisk,
      worstServed: worst >= 0 ? coverage[worst]!.subQuery : null,
      coverage,
    };
  }

  const results = selected.map(({ result, foundBy }) => ({ ...result, foundBy }));
  return {
    subQueries,
    results,
    failures,
    stats: { subQueries: subQueries.length, searches, rawResults, uniqueResults: merged.size, redundantResults: rawResults - merged.size },
    ...(risk ? { risk } : {}),
  };
}

/**
 * Host-side KnowledgeSearch (specs/knowledge-subquery-retrieval.md, "Agent tool wiring"): a compound
 * question is split into sub-queries searched in parallel and merged; a single question is searched once,
 * unchanged. The first successful response supplies method, collections and notes; results are the merge.
 */
export async function searchKnowledgeWithSubQueries<R extends { results: readonly KnowledgeSearchResult[]; embeddingNote?: string }>(
  search: (query: string) => Promise<R>,
  input: { query: string; limit: number; signal?: AbortSignal } & RiskSelectionOptions,
): Promise<R> {
  if (decomposeQuestion(input.query).length < 2) return search(input.query);
  let first: R | undefined;
  const retrieval = await retrieveWithSubQueries({
    question: input.query,
    limit: input.limit,
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.riskSelection === false ? { riskSelection: false } : {}),
    ...(input.riskBeta === undefined ? {} : { riskBeta: input.riskBeta }),
    ...(input.intentWeights === undefined ? {} : { intentWeights: input.intentWeights }),
    search: async (query) => {
      const response = await search(query);
      first ??= response;
      return response.results;
    },
  });
  // The wire schema is strict: drop the merge's `foundBy` and say what was done in the model-visible note.
  const results = retrieval.results.map(({ foundBy: _foundBy, ...result }) => result);
  const searched = `Searched ${retrieval.subQueries.length} sub-questions in parallel and merged the results: ${retrieval.subQueries.map((q) => `"${q}"`).join("; ")}.`;
  const selection = retrieval.risk?.worstServed
    ? ` Selection favored the least-served sub-question ("${retrieval.risk.worstServed}").`
    : "";
  const note = `${searched}${selection}`;
  return { ...first!, results, embeddingNote: [first!.embeddingNote, note].filter(Boolean).join(" ") } as R;
}
