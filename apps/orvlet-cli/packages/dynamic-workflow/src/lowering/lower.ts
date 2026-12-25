import ts from "typescript";
import {
  collectDiagnostics,
  createWorkflowProgram,
  WORKFLOW_FUNCTION_NAME,
  type CompileDiagnostic,
  type WorkflowProgram,
} from "../compiler/compile.js";
import { FACADE_FILE_NAME } from "../facade/dts.js";
import { isArtifactPresetOp, type ArtifactOp, type WorldReadOp } from "../facade/registry.js";
import { collectFacadeMisuse } from "../analysis/facade-misuse.js";
import {
  collectSites,
  isFacadeDeclared,
  resolveSymbol,
  type SiteTable,
} from "../analysis/sites.js";

/**
 * Lowering (instrumentation emit step): a clean workflow that has passed typecheck + analyze can be lowered to sandbox
 * **JavaScript**. Two things:
 *
 *   1. Strip types — the program has already been typechecked, so this
 *      transpiles the same source to remove type-level constructs.
 *   2. Use the site table's **static site id** to rewrite each facade call at Boundary A to `__host.*`:
 *        agent(name, persona)        -> __host.createActor("actor#2", name, persona)
 *        planner.ask<Plan>(text)     -> __host.ask("ask#3", planner, text)
 *        maybe?.ask<Plan>(text)      -> maybe === null || maybe === undefined
 *                                         ? undefined : __host.ask("ask#3", maybe, text)
 *                                       (Optional chaining short-circuits are preserved: if the receiver is nullish, the ask is skipped
 *                                        and no value is produced; if not, the receiver's value is evaluated once via a temporary variable)
 *        files.glob(p) / files.read(p)
 *                                    -> __host.worldRead("world-read#1", "glob", [p])
 *                                       __host.worldRead("world-read#2", "read", [p])
 *        report(x)                   -> __host.report("report#1", x)
 *        report(x, "perf")           -> __host.report("report#1", x, "perf")
 *        artifact.file(id, p, o)     -> __host.publishArtifact("artifact#1", "file", [id, p, o])
 *        artifact.chart(id, spec)    -> __host.declareArtifact("artifact#2", "chart", [id, spec])
 *        log(msg)                    -> __host.log(msg)
 *        phase("gate")               -> __host.enterPhase("gate") (no site id; the engine emits only one event)
 *      Joins (`Promise.all`) and fan-out use the sandbox's normal promise mechanism, not host calls, and are preserved.
 *
 * ————————————————————————————————————————————————————————————————
 * The contract (harness contract; sandbox is responsible for wrapping):
 * ————————————————————————————————————————————————————————————————
 * {@link LoweredWorkflow.code} is the lowered script's **async function body**: top-level `await` and the final
 * `return <artifact>` are legal because the harness wraps it into one async function to run, as follows:
 *
 *     const __run = async (__host) => { <code> };
 *
 * That is, the only free identifier in code is `__host` (see
 * {@link HOST_BINDING}) — the facades
 * `agent` / `log` / `files` / `phase` are all rewritten; the sandbox vm's globals
 * only need to provide the ES intrinsics plus one `__host`.
 * schema never crosses the sandbox boundary: the engine's site ids come from the product compilation schema, and code contains nothing from schema.
 *
 * {@link LoweredWorkflow.siteIds} lists all hit facade site ids, ordered by source code (asks /
 * actors / world-reads / reports / artifacts; `log`/`phase` do not occupy
 * site ids, so they are not included) — this is
 * confirmed by the harness and tests: "each site id appears exactly once".
 *
 * Determinism: printer + transpile are pure, so the same input → the same output byte for byte.
 */

/** The harness must provide the lowered code's free identifiers (Boundary A host handling). */
export const HOST_BINDING = "__host";

/** The output of lowering: the JS body to enter the sandbox + the list of hit site ids. */
export interface LoweredWorkflow {
  /** The lowered script's async function body (top-level `await` / final `return` are legal; the only free identifier is `__host`). */
  code: string;
  /** Hit facade site ids, in source order (not including `log`, which has no site id). */
  siteIds: string[];
}

/** Result of {@link lowerWorkflowScript}: a union with analysis — dirty
 * scripts are not lowered; `lowered` is only present when `ok`. */
export interface LowerResult {
  diagnostics: CompileDiagnostic[];
  ok: boolean;
  lowered?: LoweredWorkflow;
}

/** How each registered facade site is written to `__host.*` (`phase` has no site id, only a name). */
type SiteEmit =
  | { kind: "actor"; siteId: string }
  | { kind: "artifact"; siteId: string; op: ArtifactOp }
  | { kind: "ask"; siteId: string }
  /** Stage signature: no site id; takes only the name, with both ends empty (a missing name returns `void 0`). */
  | { kind: "phase"; name: string | undefined }
  | { kind: "report"; siteId: string }
  | { kind: "world-read"; siteId: string; op: WorldReadOp };

/**
 * Convenience entry point: compilation + facade site validation + site table collection + lowering, composed with `analyzeWorkflowScript`.
 * Dirty scripts (typecheck or facade site validation failures) are not
 * lowered — lowering only runs on a clean program.
 */
export function lowerWorkflowScript(scriptText: string): LowerResult {
  const workflow = createWorkflowProgram(scriptText);
  const diagnostics = collectDiagnostics(workflow.program);
  if (diagnostics.length > 0) return { diagnostics, ok: false };

  const table = collectSites(workflow);
  const misuse = collectFacadeMisuse(workflow, table);
  if (misuse.length > 0) return { diagnostics: misuse, ok: false };

  return { diagnostics, lowered: lowerWorkflow(workflow, table), ok: true };
}

/**
 * Core: lower an analyzed clean workflow to {@link LoweredWorkflow}.
 * Site calls (ask/actor/world-read) are all **ts.Node identities** (the site table holds raw call references),
 * never identified again by name/form — that would create a second source
 * of truth. `log` is not in the site table; the checker's
 * signature analysis (facade .d.ts, the same mechanism as sites.ts) identifies it, i.e. by identity rather than name.
 */
export function lowerWorkflow(workflow: WorkflowProgram, table: SiteTable): LoweredWorkflow {
  const checker = workflow.program.getTypeChecker();
  const siteMap = buildSiteMap(table);

  // First pass: instrumentation. Transform within the same scriptFile (the site table refers exactly to its nodes),
  // This way, site table entries can be identified by node; types are not removed at this time.
  const transformer: ts.TransformerFactory<ts.SourceFile> = (context) => {
    const { factory } = context;
    const hostMember = (name: string): ts.Expression =>
      factory.createPropertyAccessExpression(factory.createIdentifier(HOST_BINDING), name);
    const siteArg = (id: string): ts.Expression => factory.createStringLiteral(id);

    const visit: ts.Visitor = (node) => {
      // `args` is the only facade **value** and is not a callable item, so it is the only way to identify the rewrite level
      // Symbol: reading it is not an await point, has no site, and does not cause the result-map checker's result analysis (unlike sites)
      // identity uses the same mechanism), so the script itself declares local `args`; the symbols of the script file are analyzed and retained as before.
      //
      // intentionally**No**Injection in the packaging function `const args = ...`": The user scripts show one
      // `args` It will become a period of repeated declaration SyntaxError, The compilation period is not visible.
      if (ts.isIdentifier(node) && node.text === "args" && isFacadeArgsRead(node, checker)) {
        return hostMember("args");
      }
      if (ts.isCallExpression(node)) {
        const emit = siteMap.get(node);
        if (emit !== undefined) return lowerSited(node, emit);
        // Not a site facade Calling can only be log (agent/ask/glob/read It is a site, it is already siteMap).
        const name = facadeCalleeName(node, checker);
        if (name === "log") {
          return factory.createCallExpression(
            hostMember("log"),
            undefined,
            node.arguments.map(visitExpr),
          );
        }
      }
      return ts.visitEachChild(node, visit, context);
    };

    const visitExpr = (expr: ts.Expression): ts.Expression =>
      ts.visitNode(expr, visit) as ts.Expression;

    const lowerSited = (call: ts.CallExpression, emit: SiteEmit): ts.Expression => {
      if (emit.kind === "phase") {
        // phase("gate") -> __host.enterPhase("gate"). Signs are still
        // **no place, no place journal to** — it’s not a step of work; but
        // control flow passes
        // This is what the engine will see `phase-entered` Events), otherwise a no-node phase in the timeline
        // The name goes to the two ends of the empty, with the analyzer welding stage id The key is the same; the name is absent (not literal size,
        // 9004 the diagnosis should be stopped first `void 0` — no freedom
        // of identification is left in the sandbox `phase`.
        const name = emit.name?.trim();
        if (name === undefined || name.length === 0) return factory.createVoidZero();
        return factory.createCallExpression(hostMember("enterPhase"), undefined, [
          factory.createStringLiteral(name),
        ]);
      }
      if (emit.kind === "actor") {
        // agent(name?, persona?) -> __host.createActor(siteId, name?, persona?)
        return factory.createCallExpression(hostMember("createActor"), undefined, [
          siteArg(emit.siteId),
          ...call.arguments.map(visitExpr),
        ]);
      }
      if (emit.kind === "ask") {
        // receiver.ask<T>(instr) -> __host.ask(siteId, receiver, instr)(Removing the type <T>).
        // facade-siting guaranteed ask Must be `receiver.ask(...)` Direct call, so callee Access to properties.
        const access = call.expression as ts.PropertyAccessExpression;
        const receiver = visitExpr(access.expression);
        const loweredAsk = (recv: ts.Expression): ts.Expression =>
          factory.createCallExpression(hostMember("ask"), undefined, [
            siteArg(emit.siteId),
            recv,
            ...call.arguments.map(visitExpr),
          ]);
        if (!ts.isOptionalChain(call)) return loweredAsk(receiver);
        // Optional Chain ask (`p?.ask(x)`, `wrap?.p.ask(x)`)It cannot be unconditionally written
        // `__host.ask(siteId, <receiver>, x)` — `?.` the short road was
        // abandoned. Receiver for nullish when
        // The author’s word is “cover this time.” ask, The whole chain results undefined", The product is lower undefined
        // The engine was sentenced UnknownActor **the whole failure run** —
        // and only in the free time of the option branch,
        // It may burn a whole run after it exploded nullish Third, the guard is not a guardian
        // Compatible with the original meaning of the option chain; identifier receiver Direct re-read (no side effects), the rest of the expression hoisted
        // The temporary variable is worth one time — and tsc self-discovering
        // the option chain approach.
        const once = ts.isIdentifier(receiver)
          ? receiver
          : factory.createTempVariable(context.hoistVariableDeclaration);
        const evaluated = once === receiver ? receiver : factory.createAssignment(once, receiver);
        const isNullish = factory.createBinaryExpression(
          factory.createBinaryExpression(
            evaluated,
            factory.createToken(ts.SyntaxKind.EqualsEqualsEqualsToken),
            factory.createNull(),
          ),
          factory.createToken(ts.SyntaxKind.BarBarToken),
          factory.createBinaryExpression(
            once,
            factory.createToken(ts.SyntaxKind.EqualsEqualsEqualsToken),
            factory.createIdentifier("undefined"),
          ),
        );
        return factory.createConditionalExpression(
          isNullish,
          factory.createToken(ts.SyntaxKind.QuestionToken),
          factory.createIdentifier("undefined"),
          factory.createToken(ts.SyntaxKind.ColonToken),
          loweredAsk(once),
        );
      }
      if (emit.kind === "artifact") {
        // artifact.file(id, path, opts)  -> __host.publishArtifact(siteId, "file", [id, path, opts])
        // artifact.chart(id, spec)       -> __host.declareArtifact(siteId, "chart", [id, spec])
        // The two families**Different names**: The name is different because the two routes are different types of return ( promise vs void), while
        // The engine’s by the name of the method, not the button op division
        // — take the statement as an effect await the script should be in the
        // type level
        // They are blocked, not getting one in the operation period undefined. Real participation world-read The same: as in place
        // Packing into groups lowering Not to see op, Do not verify metanumeric numbers (verification of engines and driver).
        const member = isArtifactPresetOp(emit.op) ? "declareArtifact" : "publishArtifact";
        return factory.createCallExpression(hostMember(member), undefined, [
          siteArg(emit.siteId),
          factory.createStringLiteral(emit.op),
          factory.createArrayLiteralExpression(call.arguments.map(visitExpr)),
        ]);
      }
      if (emit.kind === "report") {
        // report(item, artifactId?) -> __host.report(siteId, item, artifactId?)
        // report go to**The Site Shot**Not that below checker Identifying the name log Route: It is
        // There is a place ( journal by site × ordinal Go to Weight replay), The identity of the site is only on the site table.
        return factory.createCallExpression(hostMember("report"), undefined, [
          siteArg(emit.siteId),
          ...call.arguments.map(visitExpr),
        ]);
      }
      // files.glob(arg)/files.read(arg) -> __host.worldRead(siteId, op, [arg])
      // The real**As for location**Pack in the number of letters: lowering Not to see op, Not to see the numbers, not to do any tests op The number and the real exam driver,
      // Adding one world-read The original language in this trip is zero change.
      return factory.createCallExpression(hostMember("worldRead"), undefined, [
        siteArg(emit.siteId),
        factory.createStringLiteral(emit.op),
        factory.createArrayLiteralExpression(call.arguments.map(visitExpr)),
      ]);
    };

    return (sourceFile) => ts.visitNode(sourceFile, visit) as ts.SourceFile;
  };

  const result = ts.transform(workflow.scriptFile, [transformer]);
  const transformed = result.transformed[0];
  if (transformed === undefined) throw new Error("lowering: transform produced no source file");

  // Only take __workflowScript__ The functional word ( wrapper/facade/export Not to enter lowered code).
  const printer = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed, removeComments: false });
  const instrumented = workflowBody(transformed)
    .map((statement) => printer.printNode(ts.EmitHint.Unspecified, statement, transformed))
    .join("\n");
  result.dispose();

  // Second: Type removal. at this time the scratch has been completed, no longer needs the nod identity, so make the text transpile-The level can be removed.
  const code = ts.transpileModule(instrumented, {
    compilerOptions: {
      isolatedModules: false,
      module: ts.ModuleKind.ESNext,
      newLine: ts.NewLineKind.LineFeed,
      removeComments: false,
      target: ts.ScriptTarget.ES2022,
    },
    reportDiagnostics: false,
  }).outputText;

  return { code, siteIds: sourceOrderSiteIds(table) };
}

/**
 * Four categories of site calls + phase Signed and built `ts.CallExpression -> SiteEmit` Shoted
 * (matched by the nod identity). Phase go this table is to get the nod
 * identity and name — it is not site id, therefore
 * Not to enter {@link sourceOrderSiteIds}.
 */
function buildSiteMap(table: SiteTable): Map<ts.CallExpression, SiteEmit> {
  const map = new Map<ts.CallExpression, SiteEmit>();
  for (const site of table.actors) map.set(site.call, { kind: "actor", siteId: site.id });
  for (const site of table.artifacts) {
    map.set(site.call, { kind: "artifact", op: site.op, siteId: site.id });
  }
  for (const site of table.asks) map.set(site.call, { kind: "ask", siteId: site.id });
  for (const marker of table.phases) map.set(marker.call, { kind: "phase", name: marker.name });
  for (const site of table.reports) map.set(site.call, { kind: "report", siteId: site.id });
  for (const site of table.worldReads) {
    map.set(site.call, { kind: "world-read", op: site.op, siteId: site.id });
  }
  return map;
}

/** was struck site id, According to the source code (the overall status of the site table) `order` The order is found). */
function sourceOrderSiteIds(table: SiteTable): string[] {
  const sited = [
    ...table.actors,
    ...table.artifacts,
    ...table.asks,
    ...table.reports,
    ...table.worldReads,
  ];
  return sited.sort((a, b) => a.order - b.order).map((site) => site.id);
}

/** positioning transform after the __workflowScript__ Functional Speech (and sites.ts of findWorkflowBody the same form). */
function workflowBody(sourceFile: ts.SourceFile): ts.NodeArray<ts.Statement> {
  for (const statement of sourceFile.statements) {
    if (
      ts.isFunctionDeclaration(statement) &&
      statement.name?.text === WORKFLOW_FUNCTION_NAME &&
      statement.body !== undefined
    ) {
      return statement.body.statements;
    }
  }
  throw new Error(`lowering: ${WORKFLOW_FUNCTION_NAME} not found in transformed source`);
}

/**
 * Calls to analyze facade callable The Name (Go) resolved signature The statement, falling facade .d.ts within),
 * otherwise undefined. And sites.ts the private facadeCalleeName the same
 * idea — according to the signing statement,
 * and not callee The expression of the wording is calculated by members of access (`files["read"](x)`)It can also be analyzed facade The method.
 * This module only recognizes it log: Locations Category facade The call is first siteMap In the fate and back, we will not go here.
 */

/**
 * True iff this `args` identifier is a READ of the facade global (not a shadowing local,
 * not a property name, not a declaration site).
 *
 * Identity comes from the checker, exactly as facade call sites do: a script that writes
 * its own `const args = ...` resolves to a symbol declared in the script file, so it is
 * left alone and keeps shadowing benignly. The syntactic guards below are for positions
 * where an identifier is not a value read at all — `x.args`, `{ args: 1 }`, and the name
 * in `const args = ...` — where rewriting would produce nonsense like `{ __host.args: 1 }`.
 */
function isFacadeArgsRead(node: ts.Identifier, checker: ts.TypeChecker): boolean {
  const parent = node.parent as ts.Node | undefined;
  if (parent !== undefined) {
    if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
    if (ts.isQualifiedName(parent) && parent.right === node) return false;
    if (
      (ts.isPropertyAssignment(parent) || ts.isPropertySignature(parent)) &&
      parent.name === node
    ) {
      return false;
    }
    if (ts.isShorthandPropertyAssignment(parent) && parent.name === node) return false;
    if (ts.isBindingElement(parent) && parent.propertyName === node) return false;
    // The statement (`const args = ...`, The parameters, import Name: That is**Building**A link, not reading facade.
    if (
      (ts.isVariableDeclaration(parent) ||
        ts.isParameter(parent) ||
        ts.isBindingElement(parent) ||
        ts.isFunctionDeclaration(parent) ||
        ts.isClassDeclaration(parent)) &&
      parent.name === node
    ) {
      return false;
    }
  }
  return isFacadeDeclared(resolveSymbol(node, checker));
}

function facadeCalleeName(call: ts.CallExpression, checker: ts.TypeChecker): string | undefined {
  const declaration = checker.getResolvedSignature(call)?.declaration;
  if (declaration === undefined || declaration.getSourceFile().fileName !== FACADE_FILE_NAME) {
    return undefined;
  }
  const name = (declaration as ts.FunctionDeclaration | ts.MethodSignature).name;
  return name !== undefined && ts.isIdentifier(name) ? name.text : undefined;
}
