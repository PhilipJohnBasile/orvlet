/**
 * Stream rules (specs/stream-rules.md): patterns watched in a model's streamed text that stop the
 * request and retry it with a correction. Pure validation and matching shared by the settings page
 * (to explain a refused rule) and the agent runtime (to match). A rule carries text only; it has no
 * field that could touch permissions, tools or the model.
 */
import { z } from "zod";

export const STREAM_RULES_FILE_NAME = "stream-rules.json";
export const STREAM_RULES_MAX = 32;
export const STREAM_RULE_PATTERN_MAX_CHARS = 200;
export const STREAM_RULE_CORRECTION_MAX_CHARS = 2_000;
export const STREAM_RULES_DEFAULT_MAX_RETRIES = 2;
export const STREAM_RULES_MAX_RETRIES_LIMIT = 5;
/** Characters of earlier text a new check still sees, so a match may span deltas. */
export const STREAM_RULE_LOOKBEHIND_CHARS = 256;

export type StreamRuleSource = "user" | "project";

export const streamRuleSchema = z
  .object({
    id: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{0,63}$/u, "A rule id is 1–64 characters: a-z, 0-9 and -."),
    name: z.string().trim().min(1).max(64).optional(),
    match: z.enum(["phrase", "regex"]),
    pattern: z.string().min(1).max(STREAM_RULE_PATTERN_MAX_CHARS),
    correction: z.string().trim().min(1).max(STREAM_RULE_CORRECTION_MAX_CHARS),
    enabled: z.boolean().optional(),
  })
  .strict();
export type StreamRule = z.infer<typeof streamRuleSchema>;

/** The loop monitor (specs/loop-monitor.md); only the user file's value is used. */
export interface LoopMonitorSettings {
  enabled: boolean;
  action: "flag" | "stop";
  /** Rolling token confidence below which a repeating stream counts as a loop, 0.05–0.99. */
  threshold: number;
}

export const LOOP_MONITOR_DEFAULT_THRESHOLD = 0.5;
export const LOOP_MONITOR_MIN_THRESHOLD = 0.05;
export const LOOP_MONITOR_MAX_THRESHOLD = 0.99;

export const loopMonitorSettingsSchema = z
  .object({
    enabled: z.boolean(),
    action: z.enum(["flag", "stop"]).optional(),
    threshold: z.number().min(LOOP_MONITOR_MIN_THRESHOLD).max(LOOP_MONITOR_MAX_THRESHOLD).optional(),
  })
  .strict();

export interface StreamRulesFile {
  version: 1;
  maxRetriesPerTurn?: number;
  rules: StreamRule[];
  loopMonitor?: LoopMonitorSettings;
}

export interface StreamRuleIssue {
  index: number;
  id?: string;
  reason: string;
}

/** Why a regex pattern is refused, or null when it may be used. */
export function checkStreamRuleRegex(pattern: string): string | null {
  if (pattern.length > STREAM_RULE_PATTERN_MAX_CHARS) {
    return `The pattern is longer than ${STREAM_RULE_PATTERN_MAX_CHARS} characters.`;
  }
  if (/\\[1-9]|\\k</u.test(pattern)) return "Backreferences are not allowed.";
  // A quantified group that itself contains a quantifier: (a+)+, (a*)*, (.{1,9})+, (a|b+)*.
  if (/\((?:[^()\\]|\\.)*(?:[+*]|\{\d+(?:,\d*)?\})(?:[^()\\]|\\.)*\)\s*(?:[+*]|\{\d+(?:,\d*)?\})/u.test(pattern)) {
    return "Nested quantifiers such as (a+)+ are not allowed.";
  }
  try {
    new RegExp(pattern, "iu");
  } catch (error) {
    return `The pattern is not a valid regular expression (${error instanceof Error ? error.message : String(error)}).`;
  }
  return null;
}

/**
 * Validates a stored file: bad rules are dropped and reported, the rest kept. A value that is not
 * a version 1 object yields no rules.
 */
export function parseStreamRulesFile(value: unknown): { file: StreamRulesFile; issues: StreamRuleIssue[] } {
  const issues: StreamRuleIssue[] = [];
  const empty: StreamRulesFile = { version: 1, rules: [] };
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { file: empty, issues: [{ index: -1, reason: "The file is not a JSON object." }] };
  }
  const record = value as Record<string, unknown>;
  if (record.version !== 1) return { file: empty, issues: [{ index: -1, reason: "Unknown version." }] };
  const rawRules = Array.isArray(record.rules) ? record.rules : [];
  const rules: StreamRule[] = [];
  const seen = new Set<string>();
  rawRules.forEach((raw, index) => {
    const parsed = streamRuleSchema.safeParse(raw);
    const id = raw && typeof raw === "object" && typeof (raw as { id?: unknown }).id === "string" ? (raw as { id: string }).id : undefined;
    if (!parsed.success) {
      issues.push({ index, ...(id ? { id } : {}), reason: parsed.error.issues[0]?.message ?? "Invalid rule." });
      return;
    }
    if (seen.has(parsed.data.id)) {
      issues.push({ index, id: parsed.data.id, reason: "The id is used twice." });
      return;
    }
    if (parsed.data.match === "regex") {
      const refused = checkStreamRuleRegex(parsed.data.pattern);
      if (refused) {
        issues.push({ index, id: parsed.data.id, reason: refused });
        return;
      }
    }
    if (rules.length >= STREAM_RULES_MAX) {
      issues.push({ index, id: parsed.data.id, reason: `Only the first ${STREAM_RULES_MAX} rules are used.` });
      return;
    }
    seen.add(parsed.data.id);
    rules.push(parsed.data);
  });
  const retries = record.maxRetriesPerTurn;
  const file: StreamRulesFile = { version: 1, rules };
  if (record.loopMonitor !== undefined) {
    const monitor = loopMonitorSettingsSchema.safeParse(record.loopMonitor);
    if (monitor.success) {
      file.loopMonitor = {
        enabled: monitor.data.enabled,
        action: monitor.data.action ?? "flag",
        threshold: monitor.data.threshold ?? LOOP_MONITOR_DEFAULT_THRESHOLD,
      };
    } else {
      issues.push({ index: -1, reason: `loopMonitor: ${monitor.error.issues[0]?.message ?? "invalid value"}.` });
    }
  }
  if (typeof retries === "number" && Number.isInteger(retries) && retries >= 1 && retries <= STREAM_RULES_MAX_RETRIES_LIMIT) {
    file.maxRetriesPerTurn = retries;
  } else if (retries !== undefined) {
    issues.push({ index: -1, reason: `maxRetriesPerTurn must be 1–${STREAM_RULES_MAX_RETRIES_LIMIT}.` });
  }
  return { file, issues };
}

/** Parses file text; unreadable JSON yields no rules. */
export function parseStreamRulesText(text: string): { file: StreamRulesFile; issues: StreamRuleIssue[] } {
  try {
    return parseStreamRulesFile(JSON.parse(text));
  } catch {
    return { file: { version: 1, rules: [] }, issues: [{ index: -1, reason: "The file is not valid JSON." }] };
  }
}

/** The rules a task runs with: user rules first, then project rules (only when trusted). */
export interface ResolvedStreamRules {
  maxRetriesPerTurn: number;
  rules: Array<StreamRule & { source: StreamRuleSource }>;
  /** Present only when the user file turned the loop monitor on (specs/loop-monitor.md). */
  loopMonitor?: LoopMonitorSettings;
}

export function resolveStreamRules(input: {
  user?: StreamRulesFile;
  project?: StreamRulesFile;
  projectTrusted: boolean;
}): ResolvedStreamRules {
  const enabled = (file: StreamRulesFile | undefined, source: StreamRuleSource) =>
    (file?.rules ?? []).filter((rule) => rule.enabled !== false).map((rule) => ({ ...rule, source }));
  return {
    // A project file cannot raise the retry budget.
    maxRetriesPerTurn: input.user?.maxRetriesPerTurn ?? STREAM_RULES_DEFAULT_MAX_RETRIES,
    rules: [...enabled(input.user, "user"), ...(input.projectTrusted ? enabled(input.project, "project") : [])],
    // A project file's loopMonitor is never used.
    ...(input.user?.loopMonitor?.enabled ? { loopMonitor: { ...input.user.loopMonitor } } : {}),
  };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export interface StreamRuleMatch {
  ruleId: string;
  ruleName: string;
  source: StreamRuleSource;
  correction: string;
  /** Up to 80 characters of the matched text. */
  excerpt: string;
}

export interface StreamRuleMatcher {
  /** Appends streamed text and returns the first rule that now matches, if any. */
  push(delta: string): StreamRuleMatch | null;
  reset(): void;
}

/** A matcher over the text of one model request. Rules that fail to compile are skipped. */
export function createStreamRuleMatcher(rules: ResolvedStreamRules["rules"]): StreamRuleMatcher {
  const compiled = rules.flatMap((rule) => {
    const source = rule.match === "phrase" ? escapeRegExp(rule.pattern) : rule.pattern;
    if (rule.match === "regex" && checkStreamRuleRegex(rule.pattern)) return [];
    try {
      return [{ rule, regex: new RegExp(source, "iu") }];
    } catch {
      return [];
    }
  });
  let text = "";
  let checkedEnd = 0;
  return {
    push(delta) {
      if (compiled.length === 0 || !delta) return null;
      text += delta;
      const start = Math.max(0, checkedEnd - STREAM_RULE_LOOKBEHIND_CHARS);
      const window = text.slice(start);
      checkedEnd = text.length;
      // Keep memory bounded: only the look-behind window is needed for later checks.
      if (text.length > STREAM_RULE_LOOKBEHIND_CHARS * 4) {
        text = text.slice(-STREAM_RULE_LOOKBEHIND_CHARS);
        checkedEnd = text.length;
      }
      for (const { rule, regex } of compiled) {
        const found = regex.exec(window);
        if (!found) continue;
        return {
          ruleId: rule.id,
          ruleName: rule.name ?? rule.id,
          source: rule.source,
          correction: rule.correction,
          excerpt: found[0].slice(0, 80),
        };
      }
      return null;
    },
    reset() {
      text = "";
      checkedEnd = 0;
    },
  };
}

/** The reminder the model receives after a rule fired. */
export function buildStreamRuleCorrection(match: Pick<StreamRuleMatch, "ruleName" | "correction">): string {
  return `Stream rule "${match.ruleName}": ${match.correction}`;
}
