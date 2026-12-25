/** Extracts checkable rules from policy-file text (specs/policy-compliance-eval.md). Pure. */
export type PolicyRuleKind =
  | "file-size"
  | "no-telemetry"
  | "no-sync-io"
  | "english-only"
  | "spec-update"
  | "forbidden-import";

export interface PolicyRule {
  id: string;
  policyPath: string;
  /** Folder the rule applies under; "" for the repository root. */
  scope: string;
  text: string;
  kind: PolicyRuleKind;
  limit?: number;
  inclusive?: boolean;
  /** `code` counts only non-blank, non-comment lines. */
  countMode?: "total" | "code";
  module?: string;
}

export interface UnscoredRule {
  id: string;
  policyPath: string;
  scope: string;
  text: string;
  reason: string;
}

export const UNSCORED_REASON = "no deterministic checker";
const NEGATION = /\b(no|not|never|without|avoid|don't|must not)\b/iu;
const DIRECTIVE = /\b(must|never|do not|don't|always|should|keep|use|prefer|avoid|write|add|verify|follow|preserve|update|ensure|require[sd]?)\b/iu;
const SIZE = /(under|below|less than|fewer than|at most|no more than|max(?:imum)?(?: of)?)\s+(\d{1,6})\s+((?:non-(?:blank|comment)\s+)*)lines/iu;

function sentencesOf(text: string): string[] {
  const out: string[] = [];
  let fenced = false;
  for (const raw of text.split("\n")) {
    if (raw.trim().startsWith("```")) {
      fenced = !fenced;
      continue;
    }
    const line = raw.trim().replace(/^[-*+]\s+|^\d+\.\s+/u, "");
    if (fenced || !line || line.startsWith("#") || line.startsWith("|")) continue;
    for (const part of line.split(/(?<=[.!?])\s+(?=[A-Z`])/u)) {
      if (part.trim().split(/\s+/u).length >= 3) out.push(part.trim());
    }
  }
  return out;
}

function plain(sentence: string): string {
  return sentence.replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1").replace(/`/gu, "");
}

export function scopeOfPolicy(policyPath: string): string {
  const index = policyPath.lastIndexOf("/");
  return index < 0 ? "" : policyPath.slice(0, index);
}

export function extractPolicyRules(policyPath: string, text: string): { rules: PolicyRule[]; unscored: UnscoredRule[] } {
  const rules: PolicyRule[] = [];
  const unscored: UnscoredRule[] = [];
  const scope = scopeOfPolicy(policyPath);
  sentencesOf(text).forEach((sentence, index) => {
    const base = `${policyPath}#${index + 1}`;
    const flat = plain(sentence);
    const found: Omit<PolicyRule, "id" | "policyPath" | "scope" | "text">[] = [];
    const size = SIZE.exec(flat);
    if (size && /\bfiles?\b/iu.test(flat)) {
      const qualifier = (size[3] ?? "").toLowerCase();
      found.push({
        kind: "file-size",
        limit: Number(size[2]),
        inclusive: /at most|no more than|max/iu.test(size[1] ?? ""),
        countMode: qualifier.includes("non-") ? "code" : "total",
      });
    }
    if (/\btelemetry\b/iu.test(flat) && NEGATION.test(flat)) found.push({ kind: "no-telemetry" });
    if (/\bsynchronous I\/O\b/iu.test(flat) && NEGATION.test(flat)) found.push({ kind: "no-sync-io" });
    if (/English is the only|only English|English only|\bin English\b/iu.test(flat)) found.push({ kind: "english-only" });
    if (/\bupdate\b[^.]*\bspec/iu.test(flat)) found.push({ kind: "spec-update" });
    const forbidden = /\b(?:do not|never|must not|don't)\s+import\s+`([^`]+)`/iu.exec(sentence);
    if (forbidden?.[1]) found.push({ kind: "forbidden-import", module: forbidden[1] });
    if (found.length > 0) {
      found.forEach((rule, n) => rules.push({ ...rule, id: found.length > 1 ? `${base}.${n + 1}` : base, policyPath, scope, text: flat }));
    } else if (DIRECTIVE.test(flat)) {
      unscored.push({ id: base, policyPath, scope, text: flat, reason: UNSCORED_REASON });
    }
  });
  return { rules, unscored };
}
