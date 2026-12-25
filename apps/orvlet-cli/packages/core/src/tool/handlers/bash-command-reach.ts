// Every command a shell line can run (specs/tool-approvals.md, "What deny and ask rules see"): the
// one helper Bash and RemoteExec deny/ask rules use. It walks the whole parse (subshells, compound
// statements, function bodies, substitutions, redirections), normalizes command names and follows
// wrappers into the commands they run. `failClosed` means the line cannot be followed; deny and ask
// rules then match. Allow rules never use this.

import { parse } from "unbash";
import type { Node, Redirect, Script, Statement, TestExpression, Word, WordPart } from "unbash";
import { expandWrapper } from "./bash-command-wrappers.js";

export const MAX_REACH_DEPTH = 8;
const MAX_LINE_LENGTH = 10_000;

export interface ReachableCommands {
  /** Every command's words, the name normalized (`\rm`, `/bin/rm` → `rm`). */
  commands: string[][];
  failClosed: boolean;
  /** Why the line cannot be followed (diagnostics and tests). */
  reasons: string[];
}

export interface ReachState extends ReachableCommands {
  functions: Set<string>;
  names: Set<string>;
}

export function failReach(state: ReachState, reason: string): void {
  state.failClosed = true;
  state.reasons.push(reason);
}

/** Backslash escapes removed, reduced to the base name. */
export function normalizeCommandName(name: string): string {
  const unescaped = name.replace(/\\(.)/gsu, "$1").replace(/\\$/u, "");
  const slash = unescaped.lastIndexOf("/");
  return slash >= 0 ? unescaped.slice(slash + 1) : unescaped;
}

export function isComputed(word: string): boolean {
  return word.includes("$") || word.includes("`");
}

function wordValue(word: Word): string {
  return word.value ?? word.text;
}

function partIsComputed(part: WordPart): boolean {
  switch (part.type) {
    case "Literal":
    case "SingleQuoted":
    case "AnsiCQuoted":
      return false;
    case "DoubleQuoted":
    case "LocaleString":
      return part.parts.some(partIsComputed);
    default:
      return true;
  }
}

function walkPart(part: WordPart, depth: number, state: ReachState): void {
  switch (part.type) {
    case "CommandExpansion":
    case "ProcessSubstitution":
      if (part.script) walkScript(part.script, depth + 1, state);
      else if (part.inner !== undefined) walkLine(part.inner, depth + 1, state);
      return;
    case "ExtendedGlob":
      if (/\$\(|`|[<>]\(/u.test(part.pattern)) failReach(state, "a substitution inside a pattern");
      return;
    case "DoubleQuoted":
    case "LocaleString":
      for (const child of part.parts) walkPart(child, depth, state);
      return;
    case "ParameterExpansion":
    case "ArithmeticExpansion":
    case "BraceExpansion":
      // Substitutions nested in these are not followed; a line that has one cannot be followed.
      if (part.text.includes("$(") || part.text.includes("`") || part.text.includes("<(")) {
        failReach(state, "a substitution inside an expansion");
      }
      return;
    default:
      return;
  }
}

function walkWord(word: Word | undefined, depth: number, state: ReachState): void {
  for (const part of word?.parts ?? []) walkPart(part, depth, state);
}

function walkRedirects(redirects: readonly Redirect[] | undefined, depth: number, state: ReachState): void {
  for (const redirect of redirects ?? []) {
    walkWord(redirect.target, depth, state);
    walkWord(redirect.body, depth, state);
  }
}

function walkTest(expression: TestExpression, depth: number, state: ReachState): void {
  switch (expression.type) {
    case "TestUnary":
      walkWord(expression.operand, depth, state);
      return;
    case "TestBinary":
      walkWord(expression.left, depth, state);
      walkWord(expression.right, depth, state);
      return;
    case "TestLogical":
      walkTest(expression.left, depth, state);
      walkTest(expression.right, depth, state);
      return;
    case "TestNot":
      walkTest(expression.operand, depth, state);
      return;
    case "TestGroup":
      walkTest(expression.expression, depth, state);
  }
}

function walkStatements(statements: readonly Statement[], depth: number, state: ReachState): void {
  for (const statement of statements) walkNode(statement, depth, state);
}

function walkNode(node: Node, depth: number, state: ReachState): void {
  switch (node.type) {
    case "Statement":
      walkNode(node.command, depth, state);
      walkRedirects(node.redirects, depth, state);
      return;
    case "Command": {
      for (const assignment of node.prefix) walkWord(assignment.value, depth, state);
      for (const word of [node.name, ...node.suffix]) walkWord(word, depth, state);
      walkRedirects(node.redirects, depth, state);
      if (!node.name) return;
      if (node.name.parts?.some(partIsComputed)) {
        failReach(state, "a computed command name");
        return;
      }
      expandCommand([node.name, ...node.suffix].map(wordValue), depth, state);
      return;
    }
    case "Pipeline":
    case "AndOr":
      for (const child of node.commands) walkNode(child, depth, state);
      return;
    case "If":
      walkNode(node.clause, depth, state);
      walkNode(node.then, depth, state);
      if (node.else) walkNode(node.else, depth, state);
      return;
    case "For":
    case "Select":
      for (const word of node.wordlist) walkWord(word, depth, state);
      walkNode(node.body, depth, state);
      return;
    case "ArithmeticFor":
      walkNode(node.body, depth, state);
      return;
    case "While":
      walkNode(node.clause, depth, state);
      walkNode(node.body, depth, state);
      return;
    case "Function":
      state.functions.add(wordValue(node.name));
      walkNode(node.body, depth, state);
      walkRedirects(node.redirects, depth, state);
      return;
    case "Subshell":
    case "BraceGroup":
      walkNode(node.body, depth, state);
      return;
    case "CompoundList":
      walkStatements(node.commands, depth, state);
      return;
    case "Case":
      walkWord(node.word, depth, state);
      for (const item of node.items) {
        for (const pattern of item.pattern) walkWord(pattern, depth, state);
        walkNode(item.body, depth, state);
      }
      return;
    case "Coproc":
      walkNode(node.body, depth, state);
      walkRedirects(node.redirects, depth, state);
      return;
    case "TestCommand":
      walkTest(node.expression, depth, state);
      return;
    case "ArithmeticCommand":
      if (node.body.includes("$(") || node.body.includes("`")) failReach(state, "a substitution in arithmetic");
      return;
    default:
      failReach(state, `unsupported syntax ${(node as { type: string }).type}`);
  }
}

function walkScript(script: Script & { errors?: unknown[] }, depth: number, state: ReachState): void {
  if (depth > MAX_REACH_DEPTH) {
    failReach(state, "nested too deeply");
    return;
  }
  if (script.errors?.length) failReach(state, "the line does not parse");
  walkStatements(script.commands, depth, state);
}

/** Commands of a command string (a line, `sh -c`, `eval`, `watch`, …). */
export function walkLine(text: string, depth: number, state: ReachState): void {
  if (depth > MAX_REACH_DEPTH) {
    failReach(state, "nested too deeply");
    return;
  }
  if (text.length > MAX_LINE_LENGTH) {
    failReach(state, "the line is too long to read");
    return;
  }
  let script: Script & { errors?: unknown[] };
  try {
    script = parse(text);
  } catch {
    failReach(state, "the line does not parse");
    return;
  }
  walkScript(script, depth, state);
}

/** Records a command and follows it when it is a wrapper. */
export function expandCommand(argv: readonly string[], depth: number, state: ReachState): void {
  if (argv.length === 0) return;
  if (depth > MAX_REACH_DEPTH) {
    failReach(state, "nested too deeply");
    return;
  }
  if (isComputed(argv[0]!)) {
    failReach(state, "a computed command name");
    return;
  }
  const name = normalizeCommandName(argv[0]!);
  const normalized = [name, ...argv.slice(1)];
  state.commands.push(normalized);
  state.names.add(name);
  expandWrapper(normalized, depth, {
    line: (text, nextDepth) => walkLine(text, nextDepth, state),
    command: (words, nextDepth) => expandCommand(words, nextDepth, state),
    fail: (reason) => failReach(state, reason),
  });
}

export function reachableCommands(line: string): ReachableCommands {
  const state: ReachState = { commands: [], failClosed: false, reasons: [], functions: new Set(), names: new Set() };
  walkLine(line, 0, state);
  for (const name of state.functions) {
    if (state.names.has(name)) failReach(state, `calls the function ${name} it defines`);
  }
  return { commands: state.commands, failClosed: state.failClosed, reasons: state.reasons };
}

/** Whether any reachable command's text (words joined by spaces) satisfies `matches`. */
export function anyReachableCommand(reach: ReachableCommands, matches: (text: string) => boolean): boolean {
  return reach.commands.some((argv) => matches(argv.join(" ")));
}
