import ts from "typescript";
import type { CompileDiagnostic, WorkflowProgram } from "../compiler/compile.js";
import { collectSites, type SiteTable } from "../analysis/sites.js";
import { createWorkflowProgram, collectDiagnostics } from "../compiler/compile.js";
// AskSpec is the engine's input contract; here we only import type (erased at compile time, no runtime cost). The engine-side
// exit-schema violation type is likewise type-only — both directions
// are pure types, so there is no import cycle.
import type { AskSpec } from "../engine/types.js";
import { SchemaEmitter, SchemaRejection } from "./emit.js";
import { harvestConstraints, mergeConstraints } from "./jsdoc.js";
import type { JsonSchema } from "./types.js";
import { SCHEMA_DIAGNOSTIC_CODE } from "./types.js";

/**
 * Schema Synthesis (compilation side): for each typed ask site, use the checker's structured view of
 * type T to produce pure JSON Schema, archived by site id (such as `ask#1`).
 *
 * Typed-value check: a typed ask is written `x.ask<T>(...)` and T is inferred to be something other than plain `string`.
 * `ask()` and `ask<string>()` are "untyped" asks (the result is the final text, not an emitted schema).
 * A non-serializable T means the ask site is rejected with a diagnostic (reusing the analysis pipeline's `CompileDiagnostic` form).
 *
 * The same check handles `report(item)`’s serializability — same
 * emitter, same diagnostic channel,
 * see {@link reportItemDiagnostics} for the rationale. A report site **does not produce a schema**; it only contributes to the diagnosis.
 */

export interface SchemaSynthesisResult {
  /** JSON Schema for each typed ask site, archived by site id. */
  schemas: Record<string, JsonSchema>;
  /** Rejection diagnostic, located at the corresponding ask site. */
  diagnostics: CompileDiagnostic[];
}

/**
 * Return the resolved type T for an ask site, or undefined for an "untyped" ask. This is the only
 * real source for the typed-ask decision: the site table (analysis/sites.ts) only keeps `call: ts.CallExpression`,
 * without a typed marker, so here we analyze it with the checker: untyped = T resolves to plain `string`
 * (`ask()` clearly implies this, as does `ask<string>()`; `type A = string; ask<A>()` will also be resolved by the checker to plain string).
 *
 * Keep it module-private: lowering, the engine, and independent
 * predicates don’t need it — a successful start run must have null
 * diagnosis. Therefore `siteId in schemas` is the typed-ask decision, but **do not** use the schemas keys to
 * build engine askSpecs: untyped sites would then be completely absent, and the engine treats absence as a link error hard failure.
 * All askSpecs construction goes through {@link buildAskSpecs} (based on the site list).
 */
function askResultType(checker: ts.TypeChecker, call: ts.CallExpression): ts.Type | undefined {
  const typeNode = call.typeArguments?.[0];
  if (typeNode === undefined) return undefined;
  const type = checker.getTypeFromTypeNode(typeNode);
  return (type.flags & ts.TypeFlags.String) !== 0 ? undefined : type;
}

/**
 * Main entry point: use the same checker as when building the site table to emit a schema for each typed ask. Matches
 * `synthesizeAskSchemas(program, siteTable)` in the docs; here it takes {@link WorkflowProgram}
 * to obtain `toScriptLoc` for location diagnostics.
 */
export function synthesizeAskSchemas(
  workflow: WorkflowProgram,
  table: SiteTable,
): SchemaSynthesisResult {
  const checker = workflow.program.getTypeChecker();
  const schemas: Record<string, JsonSchema> = {};
  const diagnostics: CompileDiagnostic[] = [];

  for (const site of table.asks) {
    const type = askResultType(checker, site.call);
    if (type === undefined) continue; // Untyped ask: the result is the final text, not an emitted schema

    try {
      const typeNode = site.call.typeArguments![0]!;
      const emitter = new SchemaEmitter(checker, typeNode);
      schemas[site.id] = attachTopDoc(emitter.emitTop(type), type, checker);
    } catch (error) {
      if (!(error instanceof SchemaRejection)) throw error;
      diagnostics.push({
        code: SCHEMA_DIAGNOSTIC_CODE,
        column: site.loc.column,
        line: site.loc.line,
        message: rejectionMessage(error, "ask result type"),
      });
    }
  }

  for (const site of table.reports) diagnostics.push(...reportItemDiagnostics(checker, site));

  return { diagnostics, schemas };
}

/**
 * `report(item)` call sites get a serializability check.
 *
 * Why report and ask schema synthesis share **the same checker walk, the same emitter, the same diagnostic channel**:
 * a report item and an artifact must agree on the same reason log, which decides
 * "what can be serialized" must be the same answer. A separate parallel
 * checker would create a second source of truth —
 * when the two sources of truth differ, only one of the results run in the panel will display as `{}`.
 *
 * Two differences from ask:
 *   1. **It does not produce a schema**. `report` has no test object —
 *      no model to submit against it, and the `item` script itself
 *      is the value that counts. Here only "whether it can be serialized" is checked; an emitted schema is intentionally dropped.
 *   2. The type it inspects is **the actual expression**, not a type annotation. The facade declares its parameter `unknown` (`unknown` is
 *      legal for any-JSON emission), so the question is "what kind of value do you actually pass?".
 *      If `x` in `report(x)` is `unknown` or normally JSON-serializable, a `Date`/function/class instance
 *      /`Promise` at the call site is rejected.
 */
function reportItemDiagnostics(
  checker: ts.TypeChecker,
  site: SiteTable["reports"][number],
): CompileDiagnostic[] {
  // A missing typecheck is reported as an error (the facade's `item` requires arguments); there is nothing to do here.
  if (site.item === undefined) return [];
  try {
    new SchemaEmitter(checker, site.item).emitTop(checker.getTypeAtLocation(site.item));
    return [];
  } catch (error) {
    if (!(error instanceof SchemaRejection)) throw error;
    return [
      {
        code: SCHEMA_DIAGNOSTIC_CODE,
        column: site.loc.column,
        line: site.loc.line,
        message: rejectionMessage(error, "report item type"),
      },
    ];
  }
}

/**
 * Convenience entry point: one-stop synthesis from script text (typecheck → site table → bundled engine-side value that callers
 * don't need to pair themselves with program+table; analyzeWorkflowScript returns the analysis scope it owns and is not touched here.
 * If the script itself fails typecheck, return its compilation diagnostics and do not synthesize.
 */
export function synthesizeWorkflowSchemas(scriptText: string): SchemaSynthesisResult {
  const workflow = createWorkflowProgram(scriptText);
  const compileDiagnostics = collectDiagnostics(workflow.program);
  if (compileDiagnostics.length > 0) return { diagnostics: compileDiagnostics, schemas: {} };
  return synthesizeAskSchemas(workflow, collectSites(workflow));
}

/**
 * Combine the site table with synthesized schemas into an engine `askSpecs`.
 *
 * **Why iterate `table.asks` instead of the keys of `schemas`**: schemas are emitted only for typed sites
 * (an untyped ask's result is the final round of text, not an emitted schema), but the engine requires askSpecs to cover **every**
 * ask site — site absence is treated as a link-error hard failure
 * (`MissingAskSpec`). Since sites and synthesized schemas
 * come from the same compilation, absence can only mean the two products were combined incorrectly; an untyped site must be explicitly recorded
 * as `{ typed: false }`, rather than relying on "not finding it means untyped" as a fallback: that fallback would silently drop
 * a typed ask — without registering `submit_result`, the final result
 * schema test disappears entirely.
 *
 * This structure is key to correctness and has only one implementation, so it lives here: every caller (run service, test harness)
 * uses it, rather than reimplementing it each time. Site tables are the
 * only real source of identity — schema keys that do not match any site
 * are ignored.
 */
export function buildAskSpecs(table: SiteTable, schemas: Record<string, JsonSchema>): Map<string, AskSpec> {
  const specs = new Map<string, AskSpec>();
  for (const site of table.asks) {
    const schema = schemas[site.id];
    specs.set(site.id, schema === undefined ? { typed: false } : { typed: true, schema });
  }
  return specs;
}

/** The top type description/Limitation: derived from its other name or symbol (named) interface/type alias). */
function attachTopDoc(schema: JsonSchema, type: ts.Type, checker: ts.TypeChecker): JsonSchema {
  const symbol = type.aliasSymbol ?? type.getSymbol();
  if (symbol === undefined) return schema;
  return mergeConstraints(schema, harvestConstraints(symbol, checker));
}

function rejectionMessage(error: SchemaRejection, subject: string): string {
  const where = error.path !== "$" && error.path.length > 0 ? ` (at ${error.path})` : "";
  return `unsupported ${subject}: ${error.reason}${where}`;
}
