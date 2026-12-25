// Removes TypeScript syntax from user-written source (RunCode programs and extensions,
// specs/programmatic-tool-calling.md and specs/extensions.md). This package already owns the
// TypeScript compiler; the helper only strips types, it never type-checks.
import ts from "typescript";

export interface TranspileDiagnostic {
  /** 1-based line in the given source, when TypeScript reports one. */
  line?: number;
  message: string;
}

export interface TranspileResult {
  code: string;
  /** Syntax errors; when present, `code` must not be run. */
  diagnostics: TranspileDiagnostic[];
}

/**
 * Transpiles TypeScript or JavaScript to ES2022. `module: "commonjs"` turns `import`/`export`
 * into `require`/`exports` (extensions); `"preserve"` leaves module syntax alone (programs, which
 * have none). Only syntactic diagnostics are reported.
 */
export function transpileTypeScriptSource(
  source: string,
  options: { fileName?: string; module: "commonjs" | "preserve" },
): TranspileResult {
  const output = ts.transpileModule(source, {
    compilerOptions: {
      esModuleInterop: true,
      isolatedModules: true,
      module: options.module === "commonjs" ? ts.ModuleKind.CommonJS : ts.ModuleKind.ESNext,
      newLine: ts.NewLineKind.LineFeed,
      removeComments: false,
      sourceMap: false,
      target: ts.ScriptTarget.ES2022,
      verbatimModuleSyntax: false,
    },
    fileName: options.fileName ?? "source.ts",
    reportDiagnostics: true,
  });
  const diagnostics = (output.diagnostics ?? [])
    .filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error)
    .map((diagnostic): TranspileDiagnostic => {
      const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
      if (diagnostic.file && diagnostic.start !== undefined) {
        const { line } = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start);
        return { line: line + 1, message };
      }
      return { message };
    });
  return { code: output.outputText, diagnostics };
}
