import { parseModule, type ESTree } from "meriyah";

/**
 * REPL code instrument pure function set (route B): the upper layer connects through persistent calls.
 *
 * Design motivation:
 * NodeReplSession supports top-level await by wrapping user code in `(async () => {...})()`, causing top-level
 * `const/let/var/function/class` to be captured in the IIFE local scope instead of the permanent vm context. Here meriyah
 * parses the top-level statements and injects `globalThis.<name> = <name>;` after each statement, copying the binding to the permanent context,
 * so that the next time `js` calls a bare name it can be resolved through the globalThis scope chain.
 *
 * This module is A-ready: if `--experimental-vm-modules` can be added in the future to upgrade to SourceTextModule (route A),
 * Just replace the executor and write a new harvest edition instrument; `parseReplCode`/`collectTopLevelBindingNames` can be reused directly
 * (parser change to move into parseReplCode internals).
 */

/** parseReplCode result: on success, carries an AST; on failure, carries parseError (does not throw; the caller handles it). */
type ParseReplCodeResult = { ast: ESTree.Program } | { parseError: Error };

/**
 * Parses REPL code into an ESTree AST. Uses meriyah.parseModule (parser change moved here = A-ready and decoupled).
 * Uses module mode + latest language; ranges allow each node's start/end (needed for instrument slicing).
 * On parse failure returns { parseError }, never throws (the caller handles it).
 */
export function parseReplCode(code: string): ParseReplCodeResult {
  try {
    const ast = parseModule(code, { next: true, ranges: true });
    return { ast };
  } catch (error) {
    return { parseError: error instanceof Error ? error : new Error(String(error)) };
  }
}

/**
 * Collects all identifier names declared by a binding pattern.
 * Covers: Identifier / ObjectPattern (including shorthand and RestElement) / ArrayPattern (hole and RestElement)
 * / AssignmentPattern (value) / RestElement.
 */
function collectPatternNames(node: ESTree.Node | null | undefined, out: string[]): void {
  if (!node) {
    // ArrayPattern holes (elision) are null; skip them.
    return;
  }
  switch (node.type) {
    case "Identifier":
      out.push(node.name);
      return;
    case "ObjectPattern":
      for (const prop of node.properties) {
        // meriyah actually outputs RestElement/Property in patterns, but the type annotation is wider.
        // (ObjectLiteralElementLike includes SpreadElement), so narrow it down one by one by type.
        const p = prop as ESTree.Node;
        if (p.type === "RestElement") {
          collectPatternNames(p.argument, out);
        } else if (p.type === "Property") {
          // The destructuring target is a value (`{x:xx}` binds xx; the shorthand `{x}` also binds x).
          collectPatternNames(p.value as ESTree.Node, out);
        } else if (p.type === "SpreadElement") {
          // By default, patterns are rarely identified as SpreadElement; they also gather arguments.
          collectPatternNames(p.argument as ESTree.Node, out);
        }
      }
      return;
    case "ArrayPattern":
      for (const el of node.elements) {
        collectPatternNames(el, out);
      }
      return;
    case "AssignmentPattern":
      // `const {x = 1} = o` / `const [a = 1] = arr`: bind to the Name on the left.
      collectPatternNames(node.left, out);
      return;
    case "RestElement":
      collectPatternNames(node.argument, out);
      return;
    default:
      // MemberExpression as a non-declaration target (destructuring a value into existing properties) does not create new bindings; ignore.
      return;
  }
}

/** Collects all binding names of the top-level statement (for instrument to use one by one). */
function collectStatementBindingNames(node: ESTree.Node): string[] {
  const names: string[] = [];
  if (node.type === "VariableDeclaration") {
    for (const decl of node.declarations) {
      collectPatternNames(decl.id, names);
    }
  } else if (node.type === "FunctionDeclaration" || node.type === "ClassDeclaration") {
    if (node.id) {
      names.push(node.id.name);
    }
  }
  return names;
}

/**
 * Dynamic `import()` is replaced with the injected `importModule()`.
 * `vm.Script` cannot directly execute import expressions, and hosts use the host loader, so only the
 * real ImportExpression AST node is replaced; symbols, comments, and `import.meta` are unaffected.
 */
function rewriteDynamicImports(code: string, ast: ESTree.Program): string {
  const starts: number[] = [];
  const seen = new Set<object>();
  const visit = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    const node = value as { type?: unknown; start?: unknown; range?: unknown };
    if (node.type === "ImportExpression") {
      const start =
        typeof node.start === "number"
          ? node.start
          : Array.isArray(node.range) && typeof node.range[0] === "number"
            ? node.range[0]
            : undefined;
      if (start !== undefined) starts.push(start);
    }
    for (const child of Object.values(value as Record<string, unknown>)) visit(child);
  };
  visit(ast);
  let rewritten = code;
  for (const start of starts.sort((left, right) => right - left)) {
    rewritten = `${rewritten.slice(0, start)}importModule${rewritten.slice(start + "import".length)}`;
  }
  return rewritten;
}

/**
 * by REPL Translation of dynamics import. User code allows the top return, while module parser Not allowed; directly analyzed failure
 * Temporary package async function Only to be reliable AST range, Remove the packaging layer again. so it will not return to the rule replacement, nor will it
 * Mistake of characters or notes `import(`.
 */
export function rewriteDynamicImportsForRepl(code: string): string {
  const direct = parseReplCode(code);
  if ("ast" in direct) return rewriteDynamicImports(code, direct.ast);

  const prefix = "(async () => {\n";
  const suffix = "\n})";
  const wrapped = `${prefix}${code}${suffix}`;
  const wrappedParsed = parseReplCode(wrapped);
  if (!("ast" in wrappedParsed)) return code;
  const rewritten = rewriteDynamicImports(wrapped, wrappedParsed.ast);
  return rewritten.slice(prefix.length, rewritten.length - suffix.length);
}

/** Ending the crossing; ranges:true down end There must be, and the lack of coat underlying to avoid the type of shrinking problems. */
function nodeEnd(node: ESTree.Node): number {
  const end = node.end ?? node.range?.[1];
  if (end === undefined) {
    throw new Error("instrument Need a nod end (parseReplCode should be brought ranges:true)");
  }
  return end;
}

/** Starting with the start; with nodeEnd, Complete value cutting for the final expression sentence. */
function nodeStart(node: ESTree.Node): number {
  const start = node.start ?? node.range?.[0];
  if (start === undefined) {
    throw new Error("instrument Need a nod start (parseReplCode should be brought ranges:true)");
  }
  return start;
}

/**
 * After each top-level statement, copy the link to permanent context, and convert the last phrase to return, to make cell
 * The completion value can be returned.Injection of a word by word guarantees that the following word is wrong when the declaration that has been executed before the error is kept.
 */
export function instrumentForContextPersistence(code: string, ast: ESTree.Program): string {
  let cursor = 0;
  let out = "";
  const lastIndex = ast.body.length - 1;
  ast.body.forEach((stmt, index) => {
    // The final top expression: transformed to return, let async-IIFE Return to the final value ( REPL to be revealed).
    // Declaration/Control flow word does not turn (the completed value is undefined, REPL The word is consistent).
    if (index === lastIndex && stmt.type === "ExpressionStatement") {
      const stmtStart = nodeStart(stmt);
      const stmtEnd = nodeEnd(stmt);
      // meriyah Yes `({ value: 1 })` of expression range Not containing the outer level.
      // from expression.start to enter return will be produced `(return ({...});)` Non-French law; must be fully
      // ExpressionStatement For borders, remove only the end of the statement semicolons.
      const expressionSource = code.slice(stmtStart, stmtEnd).replace(/;\s*$/, "");
      // Keep the original before the word trivia (the empty/Note), then put the full expression pack return (...).
      out += code.slice(cursor, stmtStart);
      out += `return (${expressionSource});`;
      cursor = nodeEnd(stmt);
      return;
    }
    const end = nodeEnd(stmt);
    // Keep the original section to the end of the phrase (including a pre-guided vacuum)/The statement and the word itself).
    out += code.slice(cursor, end);
    cursor = end;
    const names = collectStatementBindingNames(stmt);
    if (names.length > 0) {
      const assigns = names.map((name) => `globalThis.${name}=${name};`).join("");
      out += `;${assigns}`;
    }
  });
  // Keep the original section after the last sentence.
  out += code.slice(cursor);
  return out;
}
