import { collectDiagnostics, createWorkflowProgram } from "../compiler/compile.js";
import type { CompileDiagnostic } from "../compiler/compile.js";
import { collectSites } from "./sites.js";
import { collectFacadeMisuse } from "./facade-misuse.js";
import { collectWorldRunCommands } from "./world-run.js";
import { collectArtifactDeclarations, type DeclaredArtifact } from "./artifacts.js";
import { collectPhaseMarkerDiagnostics } from "./phases.js";
import { collectDuplicateActorNames, FANOUT_ACTOR_NAME_CODE } from "./actor-names.js";
import { interpret } from "./interpret.js";
import { projectSiteGraph } from "./graph.js";
import { projectCausalityGraph, type CausalityGraph } from "./causality-graph.js";
import { projectControlFlow, type ControlFlowGraph } from "./flow-graph.js";
import { projectHandoffGraph, type HandoffGraph } from "./handoff-graph.js";
import type { AnalysisCore } from "./core.js";
import type { SiteGraph } from "./types.js";

/**
 * Result of analyzing a workflow script: the same diagnostics `compileWorkflowScript`
 * produces, plus the analysis core and its two projected views.
 *
 * `ok` means "submittable": any diagnostic clears it. The core and the graphs are present
 * whenever the script was analyzable at all, which is *almost* the same thing — the one
 * diagnostic that leaves them in place is {@link FANOUT_ACTOR_NAME_CODE} (a static actor
 * name inside a fan-out). That clause describes a **run-time** failure, not something that
 * stops the analysis: the shape is perfectly analyzable, and withholding the graph would
 * hide the picture exactly when the author needs it to see which fan-out to fix. So:
 * graphs present ⟸ ok, but not the converse.
 */
export interface AnalyzeResult {
  diagnostics: CompileDiagnostic[];
  ok: boolean;
  /**
   * The all-in-one analysis artifact: taint
   * facts + temporal trace, position-free. `graph` and `causality` are pure projections
   * of it — deriving them again later needs the core only, never the script.
   */
  core?: AnalysisCore;
  graph?: SiteGraph;
  /** The presentation-level happens-before view. */
  causality?: CausalityGraph;
  /** Where execution can go next, per occurrence and per phase. */
  flow?: ControlFlowGraph;
  /** Who takes part in each phase and who hands off to whom. */
  handoff?: HandoffGraph;
  /**
   * The script is declared**User Product**: `[{id, kind}]`, Weight, and the id
   * ordered. and world.run command to collect the compound products — before the operation, we can tell what this workflow will produce.
   * Unlike the picture, it is diagnosed when not empty**Give as usual**(It is the fact that it is read directly from the site table, not depending on the explanation).
   */
  declaredArtifacts: DeclaredArtifact[];
}

/**
 * Typecheck a workflow script and, when clean, interpret it. The pipeline is
 * createWorkflowProgram -> collectSites (the site-table substrate) -> interpret (the
 * fused taint-fixpoint + temporal walk, minting the {@link AnalysisCore}) ->
 * projectSiteGraph / projectCausalityGraph (pure projections of the core).
 *
 * Between the site table and the interpretation runs the facade-siting check
 * ({@link collectFacadeMisuse}): a facade callable that escapes into value space has
 * no site, so the graph cannot represent it. Its diagnostics are surfaced exactly like
 * typechecker diagnostics — `ok: false`, graphs withheld.
 */
export function analyzeWorkflowScript(scriptText: string): AnalyzeResult {
  const workflow = createWorkflowProgram(scriptText);
  const diagnostics = collectDiagnostics(workflow.program);
  // If it can't be typechecked / a facade escapes, even the site table becomes unreliable; the product list is then simply empty (absence rather than an empty set: readers
  // Get always returns an array, so no consumer has to distinguish "no products" from "cannot analyze").
  if (diagnostics.length > 0) return { declaredArtifacts: [], diagnostics, ok: false };

  const table = collectSites(workflow);
  const misuse = collectFacadeMisuse(workflow, table);
  if (misuse.length > 0) return { declaredArtifacts: [], diagnostics: misuse, ok: false };

  // world.run literal cmd check and misuse: a Command that has already been formed has no displayable permission at run time
  // The object (the command set shown in the confirmation window, closed at compile time), so it and the "facade" call must have a site.
  // This type of error is written at edit time. phase flag equal: non-textual size
  // The name and the illegal position are not indicated.
  // literal actor duplicate name: the rule at run time (engine) createActor of DuplicateActorName),
  // This pass just moves the part of the literal that can be seen in advance to the cheap side.
  // Three together — the author can see what is going to change.
  const worldRun = collectWorldRunCommands(workflow, table);
  // The product’s compilation period rules: id It is the volume of the word, the label indicates one
  // The announced proposal, whose id is not between two members — the three items belong to the category "the runtime is no more explosive than what is taught to be written now."
  const artifacts = collectArtifactDeclarations(workflow, table);
  const authoring = [
    ...worldRun.diagnostics,
    ...artifacts.diagnostics,
    ...collectPhaseMarkerDiagnostics(workflow, table),
    ...collectDuplicateActorNames(workflow, table),
  ];
  // fan-out in the static actor The Name ( 9006)The only one in this group**Not to drop the picture**One: It says that this script is running up
  // will hit DuplicateActorName, “This code cannot be analyzed.” — the shape itself can be fully analyzed, and the picture is only cut down
  // The author needs to see which location is the most fan-out Take it out as usual `ok`(The submission is still blocked).
  // Benefit of the line: the analysis language can therefore also stick to the static name "fan-out" for this shape of graph product, otherwise a block of the road
  // Compile-time diagnostics would make its own shape impossible to represent in the corpus.
  const withholding = authoring.filter((d) => d.code !== FANOUT_ACTOR_NAME_CODE);
  if (withholding.length > 0) {
    return { declaredArtifacts: artifacts.declaredArtifacts, diagnostics: authoring, ok: false };
  }

  // One interpretation feeds everything: the core carries the taint facts AND the
  // temporal trace, and both graphs project off it without touching the AST again.
  const core = interpret(workflow, table);
  const graph = projectSiteGraph(core);
  const causality = projectCausalityGraph(core, graph);
  return {
    causality,
    core,
    declaredArtifacts: artifacts.declaredArtifacts,
    diagnostics: authoring,
    flow: projectControlFlow(core),
    graph,
    handoff: projectHandoffGraph(core, causality, graph),
    ok: authoring.length === 0,
  };
}
