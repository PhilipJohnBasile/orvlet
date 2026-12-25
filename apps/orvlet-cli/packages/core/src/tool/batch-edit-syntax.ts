import type { SyntaxValidator } from "@orvlet/shared/agent-harness-guards";
import ts from "@orvlet/dynamic-workflow/typescript";
import { parseModule, parseScript } from "meriyah";

let pythonModule: Promise<typeof import("@lezer/python")> | undefined;

/** Parse staged source without evaluating it, loading project plugins or spawning a process. */
export async function loadBatchEditSyntax(paths: readonly string[]): Promise<SyntaxValidator> {
  const hasPython = paths.some(path => /\.pyi?$/iu.test(path));
  const python = hasPython ? (await (pythonModule ??= import("@lezer/python"))).parser : undefined;
  return (path, source) => {
    if (!/\.pyi?$/iu.test(path)) return validScriptOrDocument(path, source);
    if (!python) return false;
    let valid = true;
    python.parse(source).iterate({ enter(node) {
      if (node.type.isError) valid = false;
      return valid;
    } });
    return valid;
  };
}

function validScriptOrDocument(path: string, source: string): boolean {
  if (/\.[cm]?tsx?$/iu.test(path)) {
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, false);
    return (file as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics.length === 0;
  }
  if (/\.[cm]?jsx?$/iu.test(path)) {
    const options = { next: true, jsx: path.endsWith(".jsx") };
    if (path.endsWith(".cjs")) parseScript(source, options);
    else {
      try { parseModule(source, options); }
      catch (error) {
        if (path.endsWith(".mjs")) throw error;
        parseScript(source, options);
      }
    }
    return true;
  }
  // The shared transaction already parses JSON. Plain documents need no language parser.
  return /\.(?:json|md|txt|rst)$/iu.test(path);
}
