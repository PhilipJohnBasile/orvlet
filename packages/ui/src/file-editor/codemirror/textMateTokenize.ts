// SPDX-License-Identifier: Apache-2.0
// First-party zero-dependency TextMate JSON rule evaluator (specs/file-editor.md, specs/native-dependency-diet-and-license-reduction.md).
// Supports match rules, capture-group scopes, and stateful multi-line begin/end rules with zero WASM and zero eval.
import { SYNTAX_FAMILIES, syntaxFamilyForScopes, type TextMateGrammarData } from "@orvlet/shared/editor-addons";

/** Files longer than this are only tokenized up to here; the rest stays plain text. */
export const TEXTMATE_MAX_LINES = 20_000;
export const TEXTMATE_MAX_CHARS = 2 * 1024 * 1024;
/** Lines longer than this are left plain (VS Code skips very long lines the same way). */
export const TEXTMATE_MAX_LINE_LENGTH = 5_000;

const FAMILY_INDEX = new Map<string, number>(SYNTAX_FAMILIES.map((family, index) => [family, index]));

export interface TextMateTokenizer {
  /** Flat `[from, to, familyIndex]` triples over the whole text, in document order. */
  tokenize(text: string): number[];
}

interface CaptureMap {
  readonly [group: string]: { readonly name?: string } | undefined;
}

interface RawRule {
  match?: string;
  begin?: string;
  end?: string;
  name?: string;
  contentName?: string;
  captures?: CaptureMap;
  beginCaptures?: CaptureMap;
  endCaptures?: CaptureMap;
  include?: string;
  patterns?: RawRule[];
}

interface CompiledMatchRule {
  readonly kind: "match";
  readonly regex: RegExp;
  readonly familyIndex: number | undefined;
  readonly captures: ReadonlyArray<readonly [number, number]>;
}

interface CompiledBeginEndRule {
  readonly kind: "beginEnd";
  readonly begin: RegExp;
  readonly end: RegExp;
  readonly familyIndex: number | undefined;
  readonly children: CompiledRule[];
}

type CompiledRule = CompiledMatchRule | CompiledBeginEndRule;

function scopeToFamilyIndex(scope: string | undefined): number | undefined {
  if (!scope) return undefined;
  const family = syntaxFamilyForScopes([scope]);
  return family ? FAMILY_INDEX.get(family) : undefined;
}

function compileRegex(pattern: string): RegExp | undefined {
  try {
    const cleaned = pattern.replace(/\(\?[imsx-]+\)/gu, "");
    return new RegExp(cleaned, "gdu");
  } catch {
    return undefined;
  }
}

function compileCaptures(captures: CaptureMap | undefined): Array<readonly [number, number]> {
  if (!captures || typeof captures !== "object") return [];
  const entries: Array<readonly [number, number]> = [];
  for (const [key, value] of Object.entries(captures)) {
    const group = Number(key);
    if (!Number.isInteger(group) || group < 0) continue;
    const idx = scopeToFamilyIndex(value?.name);
    if (idx !== undefined) entries.push([group, idx]);
  }
  return entries;
}

function compileRules(
  rules: RawRule[] | undefined,
  repo: Record<string, RawRule>,
  visiting: Set<string>,
): CompiledRule[] {
  if (!Array.isArray(rules)) return [];
  const out: CompiledRule[] = [];
  for (const rule of rules) {
    if (!rule || typeof rule !== "object") continue;
    if (typeof rule.include === "string" && rule.include.startsWith("#")) {
      const refName = rule.include.slice(1);
      if (!visiting.has(refName) && repo[refName]) {
        visiting.add(refName);
        out.push(...compileRules([repo[refName]!], repo, visiting));
        visiting.delete(refName);
      }
      continue;
    }
    if (typeof rule.begin === "string" && typeof rule.end === "string") {
      const begin = compileRegex(rule.begin);
      const end = compileRegex(rule.end);
      if (begin && end) {
        out.push({
          kind: "beginEnd",
          begin,
          end,
          familyIndex: scopeToFamilyIndex(rule.contentName ?? rule.name),
          children: compileRules(rule.patterns, repo, visiting),
        });
      }
      continue;
    }
    if (typeof rule.match === "string") {
      const familyIndex = scopeToFamilyIndex(rule.name);
      const captures = compileCaptures(rule.captures);
      if (familyIndex !== undefined || captures.length > 0) {
        const regex = compileRegex(rule.match);
        if (regex) out.push({ kind: "match", regex, familyIndex, captures });
      }
      continue;
    }
    if (Array.isArray(rule.patterns)) out.push(...compileRules(rule.patterns, repo, visiting));
  }
  return out;
}

function pushSpan(spans: number[], from: number, to: number, familyIndex: number | undefined): void {
  if (familyIndex === undefined || to <= from) return;
  const last = spans.length - 3;
  if (last >= 0 && spans[last + 1] === from && spans[last + 2] === familyIndex) {
    spans[last + 1] = to;
  } else {
    spans.push(from, to, familyIndex);
  }
}

function execAt(regex: RegExp, line: string, pos: number): RegExpExecArray | null {
  regex.lastIndex = pos;
  return regex.exec(line);
}

/** Compiles one TextMate JSON grammar. Throws when the grammar object is malformed. */
export function createTextMateTokenizer(grammar: TextMateGrammarData): TextMateTokenizer {
  if (!grammar || typeof grammar.scopeName !== "string" || !grammar.scopeName.trim()) {
    throw new Error("Invalid TextMate grammar: missing scopeName");
  }
  const raw = grammar as unknown as { patterns?: RawRule[]; repository?: Record<string, RawRule> };
  const rootRules = compileRules(raw.patterns, raw.repository ?? {}, new Set());

  return {
    tokenize(text) {
      const spans: number[] = [];
      let offset = 0;
      const limit = Math.min(text.length, TEXTMATE_MAX_CHARS);
      let lineNumber = 0;
      const stack: CompiledBeginEndRule[] = [];

      while (offset <= limit && lineNumber < TEXTMATE_MAX_LINES) {
        const end = text.indexOf("\n", offset);
        const lineEnd = end === -1 ? text.length : end;
        const line = text.slice(offset, lineEnd);

        if (line.length <= TEXTMATE_MAX_LINE_LENGTH && (rootRules.length > 0 || stack.length > 0)) {
          let pos = 0;
          while (pos < line.length) {
            const activeFrame = stack.at(-1);
            const activeRules = activeFrame ? activeFrame.children : rootRules;

            let bestIndex = line.length;
            let bestEndMatch: RegExpExecArray | null = null;
            let bestRule: CompiledRule | null = null;
            let bestRuleMatch: RegExpExecArray | null = null;

            if (activeFrame) {
              const endMatch = execAt(activeFrame.end, line, pos);
              if (endMatch && endMatch.index < bestIndex) {
                bestIndex = endMatch.index;
                bestEndMatch = endMatch;
              }
            }

            for (const rule of activeRules) {
              const regex = rule.kind === "match" ? rule.regex : rule.begin;
              const m = execAt(regex, line, pos);
              if (!m) continue;
              if (m.index < bestIndex) {
                bestIndex = m.index;
                bestEndMatch = null;
                bestRule = rule;
                bestRuleMatch = m;
                if (bestIndex === pos) break;
              }
            }

            if (bestEndMatch) {
              if (activeFrame) pushSpan(spans, offset + pos, offset + bestEndMatch.index + bestEndMatch[0]!.length, activeFrame.familyIndex);
              stack.pop();
              const nextPos = bestEndMatch.index + bestEndMatch[0]!.length;
              pos = nextPos > pos ? nextPos : pos + 1;
              continue;
            }

            if (bestRule && bestRuleMatch) {
              if (activeFrame && bestRuleMatch.index > pos) {
                pushSpan(spans, offset + pos, offset + bestRuleMatch.index, activeFrame.familyIndex);
              }
              const matchStart = bestRuleMatch.index;
              const matchLen = bestRuleMatch[0]!.length;
              const matchEnd = matchStart + matchLen;
              if (bestRule.kind === "beginEnd") {
                pushSpan(spans, offset + matchStart, offset + matchEnd, bestRule.familyIndex ?? activeFrame?.familyIndex);
                stack.push(bestRule);
              } else if (bestRule.captures.length > 0 && bestRuleMatch.indices) {
                let emittedCapture = false;
                for (const [group, capFamily] of bestRule.captures) {
                  const range = bestRuleMatch.indices[group];
                  if (range && range[1] > range[0]) {
                    pushSpan(spans, offset + range[0], offset + range[1], capFamily);
                    emittedCapture = true;
                  }
                }
                if (!emittedCapture) {
                  pushSpan(spans, offset + matchStart, offset + matchEnd, bestRule.familyIndex ?? activeFrame?.familyIndex);
                }
              } else {
                pushSpan(spans, offset + matchStart, offset + matchEnd, bestRule.familyIndex ?? activeFrame?.familyIndex);
              }
              pos = matchEnd > pos ? matchEnd : pos + 1;
              continue;
            }

            if (activeFrame) {
              pushSpan(spans, offset + pos, offset + line.length, activeFrame.familyIndex);
            }
            break;
          }
        }
        if (end === -1) break;
        offset = end + 1;
        lineNumber += 1;
      }
      return spans;
    },
  };
}
