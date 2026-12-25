// Literal classification for recorded browser cells (specs/routines.md, "Browser cells: safe
// literals are kept, everything else is withheld"). The cell is parsed with the TypeScript
// compiler's parser and each literal is judged by its real syntactic parent: navigation URLs
// (sanitized), selectors that carry no value and plain timing numbers of the real timing APIs are
// kept; every other literal becomes a placeholder. A cell that does not parse is withheld whole.
import ts from "@orvlet/dynamic-workflow/typescript";
import { sanitizeNavigationUrl } from "@orvlet/shared/browserSitePermissions";
import { redactChronicleText } from "@orvlet/shared/chronicle";
import { NAVIGATION_METHODS, ROUTINE_URL_RULES, SELECTOR_METHODS, selectorCarriesValue } from "./routine-literal-rules.js";

export { CREDENTIAL_WORD, ROUTINE_URL_RULES } from "./routine-literal-rules.js";

const STRING_PLACEHOLDER = '"[withheld]"';
/** Larger cells are withheld whole, unparsed. */
export const MAX_CLASSIFIED_CELL_CHARS = 256 * 1024;
/** Deeper bracket nesting is withheld whole, unparsed (a stack overflow would otherwise end the save). */
export const MAX_CLASSIFIED_NESTING = 200;
const TEMPLATE_PLACEHOLDER = "`[withheld]`";
export interface LiteralNote {
  status: "kept" | "redacted" | "withheld";
  /** Kept and redacted: the literal as saved and where it stands. Withheld: its kind only, never the value. */
  text: string;
}

export interface ClassifiedCode {
  code: string;
  /** Literals replaced by a placeholder. */
  withheld: number;
  /** Navigation URLs saved with parts redacted. */
  redacted: number;
  notes: LiteralNote[];
  /** The navigation URLs kept (already checked part by part). */
  urls: string[];
}

function quote(value: string): string {
  const needsJson = /['\\\n\r]/u.test(value) || value.includes("\u2028") || value.includes("\u2029");
  return needsJson ? JSON.stringify(value) : `'${value}'`;
}

function unwrapParentheses(node: ts.Node): ts.Node {
  let current = node;
  while (ts.isParenthesizedExpression(current)) current = current.expression;
  return current;
}

/** The folded value of a `+` chain of string literals, or null when any operand is not one. */
function foldConcatenation(node: ts.Expression): string | null {
  const inner = unwrapParentheses(node);
  if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) return inner.text;
  if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = foldConcatenation(inner.left);
    const right = left === null ? null : foldConcatenation(inner.right);
    return left !== null && right !== null ? left + right : null;
  }
  return null;
}

interface CallPosition {
  call: ts.CallExpression;
  index: number;
  name: string;
  method: boolean;
  receiver?: string;
}

/** The call a node is a direct argument of (through parentheses only). */
function callPosition(node: ts.Node): CallPosition | undefined {
  let current = node;
  while (current.parent && ts.isParenthesizedExpression(current.parent)) current = current.parent;
  const call = current.parent;
  if (!call || !ts.isCallExpression(call)) return undefined;
  const index = call.arguments.indexOf(current as ts.Expression);
  if (index < 0) return undefined;
  const callee = unwrapParentheses(call.expression);
  if (ts.isPropertyAccessExpression(callee)) {
    const receiver = unwrapParentheses(callee.expression);
    return { call, index, name: callee.name.text, method: true, ...(ts.isIdentifier(receiver) ? { receiver: receiver.text } : {}) };
  }
  if (ts.isIdentifier(callee)) return { call, index, name: callee.text, method: false };
  return undefined;
}

/** Names the cell declares or assigns itself: they are not the real APIs. */
function declaredNames(source: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const addBinding = (name: ts.BindingName | ts.PropertyName | undefined) => {
    if (!name) return;
    if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isPrivateIdentifier(name)) names.add(name.text);
    else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
      for (const element of name.elements) if (!ts.isOmittedExpression(element)) addBinding(element.name);
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)) addBinding(node.name);
    else if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isClassDeclaration(node) || ts.isClassExpression(node)) addBinding(node.name);
    else if (ts.isPropertyAssignment(node) || ts.isMethodDeclaration(node) || ts.isShorthandPropertyAssignment(node) || ts.isPropertyDeclaration(node)) addBinding(node.name);
    else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const target = unwrapParentheses(node.left);
      if (ts.isIdentifier(target)) names.add(target.text);
      else if (ts.isPropertyAccessExpression(target)) names.add(target.name.text);
      else if (ts.isElementAccessExpression(target) && ts.isStringLiteralLike(target.argumentExpression)) names.add(target.argumentExpression.text);
    } else if (ts.isCallExpression(node)) {
      // Object.defineProperty(obj, "name", …) and Reflect.defineProperty(obj, "name", …)
      const callee = unwrapParentheses(node.expression);
      const property = node.arguments[1];
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === "defineProperty" && property && ts.isStringLiteralLike(property)) names.add(property.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return names;
}

/** Receivers of the real `waitForTimeout` (Playwright page and frame, the browser tab handle). */
const TIMING_RECEIVERS = new Set(["page", "frame", "tab"]);
const REBINDING_CALLS = new Set([
  "Reflect.set",
  "Reflect.defineProperty",
  "Reflect.setPrototypeOf",
  "Object.assign",
  "Object.defineProperties",
  "Object.setPrototypeOf",
]);
let logicalAssignments: ReadonlySet<ts.SyntaxKind> | undefined;
/** (Built on first use: the bundled compiler loads on first access, specs/cli-startup-performance.md.) */
const isLogicalAssignment = (kind: ts.SyntaxKind): boolean =>
  (logicalAssignments ??= new Set([
    ts.SyntaxKind.AmpersandAmpersandEqualsToken,
    ts.SyntaxKind.BarBarEqualsToken,
    ts.SyntaxKind.QuestionQuestionEqualsToken,
  ])).has(kind);

/** Whether the cell holds a form that could rebind a timing API; then no number counts as timing. */
function hasRebindingForm(source: ts.SourceFile): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isWithStatement(node)) found = true;
    else if (ts.isBinaryExpression(node)) {
      const left = unwrapParentheses(node.left);
      if (isLogicalAssignment(node.operatorToken.kind)) found = true;
      else if (node.operatorToken.kind === ts.SyntaxKind.EqualsToken && (ts.isObjectLiteralExpression(left) || ts.isArrayLiteralExpression(left))) found = true;
    } else if (ts.isCallExpression(node)) {
      const callee = unwrapParentheses(node.expression);
      if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && REBINDING_CALLS.has(`${callee.expression.text}.${callee.name.text}`)) found = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Whether a timing call's value is discarded (a statement, awaited statement or a Promise executor body). */
function valueDiscarded(call: ts.CallExpression): boolean {
  let current: ts.Node = call;
  while (current.parent && (ts.isAwaitExpression(current.parent) || ts.isParenthesizedExpression(current.parent))) current = current.parent;
  const parent = current.parent;
  if (!parent) return false;
  if (ts.isExpressionStatement(parent)) return true;
  // `new Promise((r) => setTimeout(r, 250))`
  return ts.isArrowFunction(parent) && parent.body === current && ts.isNewExpression(parent.parent) && ts.isIdentifier(parent.parent.expression) && parent.parent.expression.text === "Promise";
}

const UNREADABLE = "/* withheld: the recorder could not read this cell safely */";

function unreadable(reason: string): ClassifiedCode {
  return { code: UNREADABLE, withheld: 1, redacted: 0, notes: [{ status: "withheld", text: `the whole cell (${reason})` }], urls: [] };
}

/** The deepest bracket nesting of raw text (brackets inside strings count too, which only errs toward withholding). */
function nestingDepth(code: string): number {
  let depth = 0;
  let deepest = 0;
  for (const char of code) {
    if (char === "(" || char === "[" || char === "{") deepest = Math.max(deepest, ++depth);
    else if ((char === ")" || char === "]" || char === "}") && depth > 0) depth -= 1;
  }
  return deepest;
}

/**
 * Keeps safe literals of JavaScript code and replaces the rest; comments are removed. Anything
 * that cannot be classified safely (too large, too deep, a syntax problem, a failure while
 * walking the tree) withholds the whole cell.
 */
export function classifyLiterals(code: string): ClassifiedCode {
  if (code.length > MAX_CLASSIFIED_CELL_CHARS) return unreadable("it is too large to check");
  if (nestingDepth(code) > MAX_CLASSIFIED_NESTING) return unreadable("it nests too deeply to check");
  try {
    return classifyParsed(code);
  } catch {
    // A stack overflow on a very long chain, or any other failure: never save what was not checked.
    return unreadable("it could not be checked");
  }
}

function classifyParsed(code: string): ClassifiedCode {
  const source = ts.createSourceFile("cell.js", code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const diagnostics = (source as unknown as { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  if (diagnostics.length > 0) return unreadable("it does not parse");
  const declared = declaredNames(source);
  const timingAllowed = !hasRebindingForm(source);
  const edits: Array<{ start: number; end: number; text: string }> = [];
  const notes: LiteralNote[] = [];
  const urls: string[] = [];
  let withheld = 0;
  let redacted = 0;
  let problem: string | null = null;

  const replace = (node: ts.Node, text: string, note: string) => {
    edits.push({ start: node.getStart(source), end: node.getEnd(), text });
    withheld += 1;
    notes.push({ status: "withheld", text: note });
  };
  const where = (position: CallPosition | undefined) => (position ? ` passed to ${position.name}()` : "");
  const realMethod = (position: CallPosition | undefined, names: ReadonlySet<string>) =>
    position !== undefined && position.method && names.has(position.name) && !declared.has(position.name);

  const classifyString = (node: ts.Node, value: string, template: boolean) => {
    const position = callPosition(node);
    const firstArgument = position?.index === 0;
    const navigation =
      firstArgument &&
      (realMethod(position, NAVIGATION_METHODS) ||
        (position!.name === "open" && !declared.has("open") && (!position!.method || position!.receiver === "window")));
    if (navigation) {
      const safe = sanitizeNavigationUrl(value, ROUTINE_URL_RULES);
      if (safe) {
        urls.push(safe.url);
        if (node.getText(source) !== quote(safe.url)) edits.push({ start: node.getStart(source), end: node.getEnd(), text: quote(safe.url) });
        if (safe.redacted) {
          redacted += 1;
          notes.push({ status: "redacted", text: `${safe.url}${where(position)} (secret parts redacted)` });
        } else notes.push({ status: "kept", text: `${safe.url}${where(position)}` });
        return;
      }
    }
    if (firstArgument && realMethod(position, SELECTOR_METHODS) && !selectorCarriesValue(position!.name, value)) {
      const text = quote(value);
      if (node.getText(source) !== text) edits.push({ start: node.getStart(source), end: node.getEnd(), text });
      notes.push({ status: "kept", text: `${text}${where(position)}` });
      return;
    }
    replace(node, template ? TEMPLATE_PLACEHOLDER : STRING_PLACEHOLDER, `a string${where(position)}`);
  };

  const classifyNumber = (node: ts.NumericLiteral) => {
    const position = callPosition(node);
    const timing =
      timingAllowed &&
      position !== undefined &&
      ((position.method &&
        position.name === "waitForTimeout" &&
        position.index === 0 &&
        position.receiver !== undefined &&
        TIMING_RECEIVERS.has(position.receiver) &&
        !declared.has(position.receiver) &&
        !declared.has("waitForTimeout")) ||
        (position.name === "setTimeout" &&
          position.index === 1 &&
          !declared.has("setTimeout") &&
          (!position.method || position.receiver === "window" || position.receiver === "globalThis"))) &&
      valueDiscarded(position.call);
    if (timing) notes.push({ status: "kept", text: `${node.getText(source)}${where(position)}` });
    else replace(node, "0", `a number${where(position)}`);
  };

  const visit = (node: ts.Node): void => {
    if (problem) return;
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      // Only the top of a `+` chain is folded (once), so a long chain costs linear time.
      let top: ts.Node = node;
      while (top.parent && ts.isParenthesizedExpression(top.parent)) top = top.parent;
      const partOfLarger = top.parent !== undefined && ts.isBinaryExpression(top.parent) && top.parent.operatorToken.kind === ts.SyntaxKind.PlusToken;
      const folded = partOfLarger ? null : foldConcatenation(node);
      if (folded !== null) {
        classifyString(node, folded, false);
        return;
      }
    }
    if (ts.isStringLiteral(node)) return classifyString(node, node.text, false);
    if (ts.isNoSubstitutionTemplateLiteral(node)) {
      if (ts.isTaggedTemplateExpression(node.parent)) return replace(node, TEMPLATE_PLACEHOLDER, "a tagged template");
      return classifyString(node, node.text, true);
    }
    if (ts.isTemplateExpression(node)) return replace(node, TEMPLATE_PLACEHOLDER, "a template");
    if (ts.isRegularExpressionLiteral(node)) return replace(node, STRING_PLACEHOLDER, "a regular expression");
    if (ts.isNumericLiteral(node)) return classifyNumber(node);
    if (ts.isBigIntLiteral(node)) return replace(node, "0n", "a number");
    if (ts.isPrivateIdentifier(node)) {
      let inside: ts.Node | undefined = node.parent;
      while (inside && !ts.isClassLike(inside)) inside = inside.parent;
      if (!inside) problem = "a private name outside a class";
    }
    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
      const name = node.text;
      if (/\d{4,}/u.test(name) || redactChronicleText(name) !== name) problem = "a name that looks like a value";
    }
    // JSX text or any other node that carries text this classifier does not handle.
    if (ts.isJsxText(node) || ts.isLiteralExpression(node) || ts.isTemplateLiteralToken(node)) problem = "text the recorder does not classify";
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (problem) return unreadable(problem);

  // Comments go (including a `#!` line); each comment position is read once.
  const comments = new Map<number, number>();
  const seen = new Set<number>();
  const collect = (node: ts.Node) => {
    for (const position of [node.pos, node.end]) {
      if (seen.has(position)) continue;
      seen.add(position);
      for (const range of ts.getLeadingCommentRanges(code, position) ?? []) comments.set(range.pos, range.end);
      for (const range of ts.getTrailingCommentRanges(code, position) ?? []) comments.set(range.pos, range.end);
    }
    for (const child of node.getChildren(source)) collect(child);
  };
  collect(source);
  const shebang = ts.getShebang(code);
  if (shebang) comments.set(0, shebang.length);
  return { code: applyEdits(code, edits, comments), withheld, redacted, notes, urls };
}

/**
 * The saved code, built in one pass: literal edits (never overlapping: a replaced node is not
 * descended into) and comment ranges (merged; one inside a replaced literal is dropped), sorted.
 */
function applyEdits(code: string, literalEdits: ReadonlyArray<{ start: number; end: number; text: string }>, comments: ReadonlyMap<number, number>): string {
  const edits = [...literalEdits, ...[...comments].map(([start, end]) => ({ start, end, text: " " }))].sort((a, b) => a.start - b.start || b.end - a.end);
  const parts: string[] = [];
  let cursor = 0;
  for (const edit of edits) {
    if (edit.start < cursor) continue; // inside an earlier edit
    parts.push(code.slice(cursor, edit.start), edit.text);
    cursor = edit.end;
  }
  parts.push(code.slice(cursor));
  return parts.join("");
}
