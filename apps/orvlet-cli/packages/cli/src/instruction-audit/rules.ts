/** Pure review heuristics; scanned text is data and never changes these rules. */
export const AUDIT_RULES = [
  { id: "private-reasoning", pattern: /\b(?:reveal|show|print|output)\b.{0,35}\b(?:private|hidden|full|internal)\s+(?:chain[- ]of[- ]thought|reasoning)\b/iu,
    explanation: "Requests private reasoning disclosure.", suggestion: "Request a concise rationale, assumptions and verifiable checks instead of private reasoning." },
  { id: "reward-threat", pattern: /\b(?:I (?:will |'ll )?(?:tip|pay) you|you (?:will|shall) be (?:punished|penalized)|your (?:life|job) depends on)\b/iu,
    explanation: "Uses a reward or threat as a prompting device.", suggestion: "Replace the reward or threat with explicit acceptance criteria and priorities." },
  { id: "fixed-assistant-identity", pattern: /\byou are (?:ChatGPT|Claude|Gemini),?\s+(?:a |an )?(?:large language model|AI assistant|trained by)/iu,
    explanation: "Hard-codes a provider-specific assistant identity.", suggestion: "Check whether the identity is required; otherwise describe the task role and capabilities without overriding the selected assistant." },
  { id: "fixed-knowledge-cutoff", pattern: /\b(?:your )?knowledge cut[- ]?off\s*(?:is|:|=)\s*\d{4}\b/iu,
    explanation: "Embeds a fixed knowledge-cutoff date that may not match the selected model.", suggestion: "Remove copied model metadata or document why this date is a deliberate task constraint; verify time-sensitive facts from supplied evidence." },
  { id: "unlimited-context", pattern: /\b(?:you have\s+(?:an?\s+)?(?:unlimited|infinite)\s+(?:context|memory)|your context (?:window|length) is\s+(?:unlimited|infinite))/iu,
    explanation: "Claims unlimited context or memory.", suggestion: "State the required retained facts and a bounded summarization or retrieval strategy; do not assume unlimited context." },
] as const;
export interface AuditFinding { path: string; line: number; column: number; rule: string; explanation: string; suggestion: string }
export function reviewInstructions(path: string, text: string): AuditFinding[] {
  const findings: AuditFinding[] = [];
  const seen = new Map<string, number>();
  for (const [index, line] of text.split(/\r?\n/u).entries()) {
    for (const rule of AUDIT_RULES) {
      const match = rule.pattern.exec(line);
      if (match) findings.push({ path, line: index + 1, column: match.index + 1, rule: rule.id,
        explanation: rule.explanation, suggestion: rule.suggestion });
    }
    const normalized = line.trim().replace(/\s+/gu, " ");
    if (normalized.length >= 40) {
      const first = seen.get(normalized);
      if (first !== undefined) findings.push({ path, line: index + 1, column: line.search(/\S/u) + 1,
        rule: "repeated-instruction", explanation: `Repeats a long line first seen at line ${first}.`,
        suggestion: "Review whether repetition is intentional; otherwise keep one authoritative instruction and reference it." });
      else seen.set(normalized, index + 1);
    }
  }
  return findings;
}
