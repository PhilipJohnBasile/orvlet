/**
 * Specialist factory tools in the Specialist workbench (rows 2718-2724, specs/specialist-factory.md and
 * specs/specialist-workbench.md). Each entry runs the real pure library on JSON the user edits; the
 * results are the library's own receipts, refusals and status text. Nothing here calls a model or the
 * network: the difficulty-band tool measures the verifier on k answers per question that the caller
 * supplies, and names that source in its result.
 */
import { CANON_DOMAINS, CANON_PACKS, canonRules, enableCanon } from "./domain-canon-packs.js";
import {
  RoundLedger,
  auditReceipt,
  auditedGate,
  bandReceipt,
  filterTrainingData,
  fitCompositeReport,
  labelAnswer,
  loadJudge,
  presentAnswer,
  runGate,
  selectBestOfN,
  type ExternalInfoKind,
  type GateRule,
  type GoldSet,
} from "./specialist-factory.js";

export interface FactoryToolContext {
  askModel?: (prompt: string) => Promise<string>;
}

export interface FactoryTool {
  id: string;
  group: "gates";
  rows: readonly number[];
  title: string;
  help: string;
  /** Pretty-printed JSON the user can edit. */
  sample: string;
  run: (input: unknown, context?: FactoryToolContext) => Promise<unknown> | unknown;
}

const json = (value: unknown): string => JSON.stringify(value, null, 2);
// Inputs are user-edited JSON; each tool reads the fields it documents in `sample`.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const FIX_RULES: GateRule[] = [{ id: "fix-prefix", description: "The answer starts with fix:", must: "^fix: " }];

/** Row 2718: a gold-set audit records both rates and gates a filter and a best-of-N selection. */
function gateAudit(input: Any) {
  const rules = input.rules as GateRule[];
  const gate = auditedGate(rules, input.gold as GoldSet);
  const examples = (input.examples as Array<{ answer: string }>) ?? [];
  const candidates = (input.candidates as string[]) ?? [];
  const attach = () => {
    const result: { filter: unknown; bestOfN: unknown } = { filter: null, bestOfN: null };
    try {
      result.filter = filterTrainingData(gate, examples);
    } catch (error) {
      result.filter = { refused: errorMessage(error) };
    }
    try {
      result.bestOfN = selectBestOfN(gate, candidates);
    } catch (error) {
      result.bestOfN = { refused: errorMessage(error) };
    }
    return result;
  };
  const leaky = auditedGate(rules, input.leakyGold as GoldSet);
  const refusals: { filter?: string; bestOfN?: string } = {};
  try {
    filterTrainingData(leaky, examples);
  } catch (error) {
    refusals.filter = errorMessage(error);
  }
  try {
    selectBestOfN(leaky, candidates);
  } catch (error) {
    refusals.bestOfN = errorMessage(error);
  }
  return {
    audit: { ...gate.audit, receipt: auditReceipt(gate.audit) },
    attach: attach(),
    leakyAudit: auditReceipt(leaky.audit),
    refusals,
  };
}

/** Row 2720: weights fitted on a gold set, the composite measured against every single gate, exported and reloaded. */
function compositeGate(input: Any) {
  const gateList = input.gates as Array<{ id: string; rules: readonly GateRule[] }>;
  const fitted = fitCompositeReport(gateList, input.gold as GoldSet);
  const judge = loadJudge(JSON.parse(JSON.stringify(fitted.judgeExport)) as typeof fitted.judgeExport);
  return {
    report: fitted.report,
    judgeBytes: JSON.stringify(fitted.judgeExport).length,
    exported: fitted.judgeExport,
    scores: (input.candidates as string[]).map((answer) => ({ answer, ...judge(answer) })),
  };
}

/** Row 2721: rounds 1-3 start; later rounds are refused unless the previous round added external information. */
function roundGuard(input: Any) {
  const ledger = new RoundLedger();
  const rounds = input.rounds as Array<{ added: Array<{ kind: ExternalInfoKind; count: number; note?: string }> }>;
  let refusedAt: number | null = null;
  let refusal = "";
  for (const entry of rounds) {
    try {
      ledger.startNext();
      ledger.record(entry.added ?? []);
    } catch (error) {
      refusedAt = ledger.report().length + 1;
      refusal = errorMessage(error);
      break;
    }
  }
  const allowed = new RoundLedger();
  const allowedRounds = input.allowedRounds as Array<{ added: Array<{ kind: ExternalInfoKind; count: number; note?: string }> }>;
  for (const entry of allowedRounds) {
    allowed.startNext();
    allowed.record(entry.added ?? []);
  }
  return { refusedAt, refusal, rounds: ledger.report(), allowed: { rounds: allowed.report(), next: allowed.startNext() } };
}

/** Row 2723: a domain answer carries its status; only an audited pass is presented as verified. */
function answerStatus(input: Any) {
  const domain = input.domain as (typeof CANON_DOMAINS)[number];
  const pack = CANON_PACKS[domain];
  if (!pack) throw new Error(`Unknown domain ${JSON.stringify(domain)}.`);
  const rules = canonRules(pack);
  const cases = input.cases as { verified: string; failed: string; unverifiable: string };
  const describe = (gateUsable: boolean, answer: string) => {
    const labelled = labelAnswer({ gateUsable, gateRules: rules, answer });
    return { label: labelled.label, failed: labelled.failed, presented: presentAnswer({ label: labelled.label, answer, failed: labelled.failed }) };
  };
  return { domain, cases: { verified: describe(true, cases.verified), failed: describe(true, cases.failed), unverifiable: describe(false, cases.unverifiable) } };
}

/** Row 2719: the verifier runs on k supplied answers per question; the band receipt records the counts. */
function difficultyBand(input: Any) {
  const rules = input.rules as GateRule[];
  const questions = input.questions as Array<{ question: string; answers: readonly string[] }>;
  const measured = questions.map((entry) => ({ question: entry.question, passes: entry.answers.filter((answer) => runGate(rules, answer).passed).length, runs: entry.answers.length }));
  return { answerSource: input.answerSource ?? "supplied base-model answers", measured, receipt: bandReceipt(measured, input.band) };
}

/** Row 2724: list the built-in domain canon packs, each with its audit, and enable one. */
function canonPack(input: Any) {
  const packs = CANON_DOMAINS.map((domain) => {
    const enabled = enableCanon(domain);
    return { domain, title: enabled.pack.title, masters: enabled.pack.masters, audit: auditReceipt(enabled.gate.audit), tasks: enabled.pack.tasks };
  });
  const domain = (input.domain as (typeof CANON_DOMAINS)[number]) ?? CANON_DOMAINS[0];
  if (!CANON_DOMAINS.includes(domain)) throw new Error(`Unknown domain ${JSON.stringify(domain)}.`);
  const enabled = enableCanon(domain);
  return {
    domains: CANON_DOMAINS,
    packs,
    enabled: { domain, system: enabled.system, audit: auditReceipt(enabled.gate.audit), tasks: enabled.pack.tasks },
  };
}

export const FACTORY_TOOLS: readonly FactoryTool[] = [
  {
    id: "gate-audit",
    group: "gates",
    rows: [2718],
    title: "Audited gate: gold-set rates before filtering or best-of-N",
    help: "Runs the gate on known-good and known-bad answers and records both error rates. A usable gate then keeps training examples and picks a best-of-N answer; the leaky gold set shows both calls refused with the reason.",
    sample: json({
      rules: FIX_RULES,
      gold: { good: ["fix: cache the parsed manifest", "fix: close the socket on error", "fix: validate the tag before saving", "fix: retry once on a dropped lease"], bad: ["cache the parsed manifest", "close the socket on error", "validate the tag before saving", "retry once on a dropped lease"] },
      leakyGold: { good: ["fix: cache the parsed manifest", "fix: close the socket on error", "fix: validate the tag before saving"], bad: ["fix: change nothing", "fix: rename the variable", "fix: bump the version"] },
      examples: [{ answer: "fix: keep this example" }, { answer: "drop this example" }],
      candidates: ["drop this candidate", "fix: choose this one"],
    }),
    run: gateAudit,
  },
  {
    id: "composite-gate",
    group: "gates",
    rows: [2720],
    title: "Composite verifier with fitted weights and an exported judge",
    help: "Fits one weight per gate on the gold set, chooses the acceptance threshold, reports the composite against every single gate, then exports the judge as plain JSON and reloads it to score answers.",
    sample: json({
      gates: [
        { id: "value", rules: [{ id: "value", description: "names a value", must: "\\bvalue\\b" }] },
        { id: "anchor", rules: [{ id: "anchor", description: "names an anchor", must: "\\banchor\\b" }] },
        { id: "example", rules: [{ id: "example", description: "gives an example", must: "\\bexample\\b" }] },
      ],
      gold: { good: ["value anchor example", "value anchor example two", "value anchor example three"], bad: ["value", "anchor", "example", "value anchor", "anchor example"] },
      candidates: ["value anchor example", "value anchor", "value"],
    }),
    run: compositeGate,
  },
  {
    id: "round-guard",
    group: "gates",
    rows: [2721],
    title: "Self-improvement round guard",
    help: "Runs the round ledger: rounds 1-3 start, round 4 is refused when the previous round added no external information, and the report lists what each round added. The allowed ledger shows round 4 starting after a round that added a teacher answer.",
    sample: json({
      rounds: [
        { added: [] },
        { added: [] },
        { added: [] },
        { added: [{ kind: "tool_result", count: 2, note: "would start only after external information" }] },
      ],
      allowedRounds: [
        { added: [{ kind: "real_data", count: 4 }] },
        { added: [{ kind: "teacher_answer", count: 12 }] },
        { added: [{ kind: "tool_result", count: 7 }] },
      ],
    }),
    run: roundGuard,
  },
  {
    id: "answer-status",
    group: "gates",
    rows: [2723],
    title: "Answer status: verified, unverifiable or failed",
    help: "Labels a domain answer with the domain canon's audited rules and shows the text a user sees. A failed answer and an answer with no usable gate are never presented as verified; the first line is the status.",
    sample: json({
      domain: "security",
      cases: {
        verified: "Start from the threat model: who is the attacker and what do they want. Then apply least privilege, for example a database role limited to 3 tables, and fail closed when the check errors.",
        failed: "Add a firewall and a strong password and you should be safe from hackers, and check on it once in a while.",
        unverifiable: "Start from the threat model and apply least privilege, for example a database role limited to 3 tables.",
      },
    }),
    run: answerStatus,
  },
  {
    id: "difficulty-band",
    group: "gates",
    rows: [2719],
    title: "Difficulty band measured by the verifier k times",
    help: "Runs the verifier on k supplied base-model answers per question, then keeps only questions whose pass rate is inside the chosen band and records the band, kept, too-easy and too-hard counts.",
    sample: json({
      answerSource: "base model, k=4 samples per question",
      rules: FIX_RULES,
      band: { min: 0.25, max: 0.75 },
      questions: [
        { question: "Write a fix commit subject for a cache bug.", answers: ["fix: load the manifest once", "fix: drop the stale entry", "fix: lock the cache", "fix: release on error"] },
        { question: "Write a fix commit subject for a socket bug.", answers: ["fix: close the socket", "close socket", "socket cleanup", "fix: retry the read"] },
        { question: "Write a fix commit subject for a parser bug.", answers: ["parser", "a parser fix", "handle the parse error", "fix parsing"] },
        { question: "Write a fix commit subject for a lease bug.", answers: ["fix: renew the lease", "lease renewal", "renew leases", "leases"] },
      ],
    }),
    run: difficultyBand,
  },
  {
    id: "canon-pack",
    group: "gates",
    rows: [2724],
    title: "Domain canon packs with a gate per domain",
    help: "Lists the built-in domain canon packs and their gold-set audits, then enables one: its heritage system prompt, its audited gate result and its fixed task set. Each gate is audited before it can be attached.",
    sample: json({ domain: "art" }),
    run: canonPack,
  },
];
