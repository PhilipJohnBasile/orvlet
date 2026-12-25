// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3194: keyboard rules. A rule is { key, command, when? }; `when` is a small expression over named
// conditions (terminalFocus, composerFocus, turnRunning, isDesktop, isMac, sidebarFocus, settingsOpen) with `!`,
// `&&`, `||` and parentheses. The last rule whose key matches and whose `when` holds wins. A rule that does not
// parse, names a command or condition that does not exist, or has a key that is not a key binding is ignored and
// reported; the other rules still apply. Pure.
import { SHORTCUT_COMMANDS, parseShortcutBinding } from "./shortcutCommands.js";

export const SHORTCUT_WHEN_CONDITIONS = [
  "terminalFocus",
  "composerFocus",
  "composerEmpty",
  "sidebarFocus",
  "settingsOpen",
  "turnRunning",
  "isDesktop",
  "isMac",
] as const;
export const UNASSIGNED_SHORTCUT_COMMAND = "unassigned" as const;
export type ShortcutWhenCondition = (typeof SHORTCUT_WHEN_CONDITIONS)[number];
export type ShortcutWhenContext = Partial<Record<ShortcutWhenCondition, boolean>>;

type Node =
  | { type: "name"; name: string }
  | { type: "not"; value: Node }
  | { type: "and"; left: Node; right: Node }
  | { type: "or"; left: Node; right: Node };

type Token = { type: "name"; name: string } | { type: "op"; op: "!" | "&&" | "||" | "(" | ")" };

function tokenize(text: string): Token[] | string {
  const tokens: Token[] = [];
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    if (/\s/u.test(char)) {
      index += 1;
    } else if (char === "(" || char === ")" || char === "!") {
      tokens.push({ type: "op", op: char });
      index += 1;
    } else if (text.startsWith("&&", index) || text.startsWith("||", index)) {
      tokens.push({ type: "op", op: text.slice(index, index + 2) as "&&" | "||" });
      index += 2;
    } else if (/[A-Za-z]/u.test(char)) {
      let end = index + 1;
      while (end < text.length && /[A-Za-z0-9]/u.test(text[end]!)) end += 1;
      tokens.push({ type: "name", name: text.slice(index, end) });
      index = end;
    } else {
      return `unexpected "${char}"`;
    }
  }
  return tokens;
}

export type ParsedWhen = { ok: true; evaluate: (context: ShortcutWhenContext) => boolean } | { ok: false; error: string };

export function parseWhenExpression(text: string): ParsedWhen {
  const tokens = tokenize(text);
  if (typeof tokens === "string") return { ok: false, error: tokens };
  if (tokens.length === 0) return { ok: false, error: "the condition is empty" };
  let position = 0;
  let failure: string | null = null;
  const fail = (message: string): Node => {
    failure ??= message;
    return { type: "name", name: "" };
  };
  const peek = () => tokens[position];
  const parseOr = (): Node => {
    let left = parseAnd();
    while (peek()?.type === "op" && (peek() as { op: string }).op === "||") {
      position += 1;
      left = { type: "or", left, right: parseAnd() };
    }
    return left;
  };
  const parseAnd = (): Node => {
    let left = parseUnary();
    while (peek()?.type === "op" && (peek() as { op: string }).op === "&&") {
      position += 1;
      left = { type: "and", left, right: parseUnary() };
    }
    return left;
  };
  const parseUnary = (): Node => {
    const token = peek();
    if (!token) return fail("the condition ends too early");
    position += 1;
    if (token.type === "name") {
      return (SHORTCUT_WHEN_CONDITIONS as readonly string[]).includes(token.name) ? token : fail(`"${token.name}" is not a known condition`);
    }
    if (token.op === "!") return { type: "not", value: parseUnary() };
    if (token.op === "(") {
      const inner = parseOr();
      const close = peek();
      if (close?.type === "op" && close.op === ")") position += 1;
      else fail('a ")" is missing');
      return inner;
    }
    return fail(`unexpected "${token.op}"`);
  };
  const tree = parseOr();
  if (failure === null && position < tokens.length) failure = "extra text after the condition";
  if (failure !== null) return { ok: false, error: failure };
  const evaluate = (node: Node, context: ShortcutWhenContext): boolean => {
    switch (node.type) {
      case "name":
        return context[node.name as ShortcutWhenCondition] === true;
      case "not":
        return !evaluate(node.value, context);
      case "and":
        return evaluate(node.left, context) && evaluate(node.right, context);
      case "or":
        return evaluate(node.left, context) || evaluate(node.right, context);
    }
  };
  return { ok: true, evaluate: (context) => evaluate(tree, context) };
}

export interface ShortcutRule {
  key: string;
  command: string;
  when?: string;
}

export interface ParsedShortcutRule extends ShortcutRule {
  evaluate: (context: ShortcutWhenContext) => boolean;
}

export interface ShortcutRulesResult {
  rules: ParsedShortcutRule[];
  issues: Array<{ index: number; message: string }>;
}

const COMMAND_IDS: ReadonlySet<string> = new Set(SHORTCUT_COMMANDS.map((entry) => entry.id));
const SCRIPT_COMMAND = /^script\.([A-Za-z0-9_-]{1,64})\.run$/u;

/** The project action id a `script.<id>.run` command runs, or null for any other command. */
export function scriptCommandActionId(command: string): string | null {
  return SCRIPT_COMMAND.exec(command)?.[1] ?? null;
}

/** True when a rule explicitly unassigns a built-in default shortcut binding (WS-2E). */
export function isUnassignedShortcutCommand(command: string): boolean {
  return command === UNASSIGNED_SHORTCUT_COMMAND;
}

/** Creates an explicit unassign override rule for a key binding. */
export function createUnassignShortcutRule(key: string, when?: string): ShortcutRule {
  return when?.trim()
    ? { key, command: UNASSIGNED_SHORTCUT_COMMAND, when: when.trim() }
    : { key, command: UNASSIGNED_SHORTCUT_COMMAND };
}

/** Parses the rules text (a JSON array). Invalid rules are dropped and reported by position. */
export function parseShortcutRules(text: string): ShortcutRulesResult {
  const trimmed = text.trim();
  if (!trimmed) return { rules: [], issues: [] };
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return { rules: [], issues: [{ index: -1, message: "The rules are not valid JSON." }] };
  }
  if (!Array.isArray(value)) return { rules: [], issues: [{ index: -1, message: "The rules must be a JSON array." }] };
  const rules: ParsedShortcutRule[] = [];
  const issues: ShortcutRulesResult["issues"] = [];
  value.forEach((entry, index) => {
    if (typeof entry !== "object" || entry === null) {
      issues.push({ index, message: "A rule must be an object with key and command." });
      return;
    }
    const record = entry as Record<string, unknown>;
    if (typeof record.key !== "string" || parseShortcutBinding(record.key) === null) {
      issues.push({ index, message: `"${String(record.key)}" is not a key binding.` });
      return;
    }
    if (
      typeof record.command !== "string" ||
      !(
        COMMAND_IDS.has(record.command) ||
        record.command === UNASSIGNED_SHORTCUT_COMMAND ||
        SCRIPT_COMMAND.test(record.command)
      )
    ) {
      issues.push({ index, message: `"${String(record.command)}" is not a command.` });
      return;
    }
    let evaluate: ParsedShortcutRule["evaluate"] = () => true;
    if (record.when !== undefined) {
      if (typeof record.when !== "string") {
        issues.push({ index, message: "when must be text." });
        return;
      }
      const parsed = parseWhenExpression(record.when);
      if (!parsed.ok) {
        issues.push({ index, message: `when: ${parsed.error}.` });
        return;
      }
      evaluate = parsed.evaluate;
    }
    rules.push({ key: record.key, command: record.command, ...(typeof record.when === "string" ? { when: record.when } : {}), evaluate });
  });
  return { rules, issues };
}

/** The command the last matching rule names, or null. `matches` says whether an event matches a rule's key. */
export function resolveRuleCommand(
  rules: readonly ParsedShortcutRule[],
  matches: (key: string) => boolean,
  context: ShortcutWhenContext,
): string | null {
  for (let index = rules.length - 1; index >= 0; index -= 1) {
    const rule = rules[index]!;
    if (matches(rule.key) && rule.evaluate(context)) return rule.command;
  }
  return null;
}
