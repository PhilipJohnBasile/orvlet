/**
 * The name actor Replacement period courtesy and diagnosis.
 *
 * The rule itself is**Operation period**The engine is createActor Repeat the name of the air, hit it run Class Failure
 * (`DuplicateActorName`). The reason is named actor It is a repair ( amend-resume)Cache Imported Identity Key,
 * and any run it is a potential forward for future reforms — the name in
 * the front drive will allow the importation of matching differences.
 *
 * Do here**Half of the word can be seen**, Two subjects:
 *
 * 1. **Two of the same names**: Two of `agent(...)` The valid name of the site is the same string letter size, in the latter one can be recorded
 *    Location diagnosis, allowing the author to change the name on the cheap side, rather than run to half failure
 *    (`` `worker-${i}` ``, identifiers and starts shorthand all of them
 *    jumped — they can only be checked during the operation period.
 * 2. **fan-out The static name**: a `agent("x")` The site runs fan-out In the body, each element is created a new one
 *    actor they share the same name — one site, N the second name, the
 *    operation period inevitably fails.
 *
 * The word 1 **No misinformation, no misinformation**: Crossing over a possible re-named site is no cost (the engine’s bottom), and mistaken one
 * The legal script will prevent submission.
 *
 * `.map` The collection may only ≤1 one
 * The elements, the scripts are legal during the period of operation, so
 * the sentence is in theory misreported. The reason for accepting it is
 * asymmetrical cost —
 * Repair is free (changed to element name) `` `x-${item}` `` or anonymous), without reporting the cost is the model burns the whole run
 * I learned this rule.`paths.map((p) => agent("reviewer").ask(…))` It is fan-out The teaching book writing,
 * Staying silent to the operation period is the worst.
 *
 * fan-out The judgment**Classification of Repeated Site Table**(`analysis/sites.ts` of `IterationCandidate`: With the Union
 * Multiple methods of reversal + `for...of`), Not to make a cycle identification itself anymore. the cost is normal `for` / `while` /
 * `do` the circle is not in that category and therefore is not covered by
 * the book sentence — they fall back to the phrase 1 the old behavior
 * (not seen, to the operation period).
 * That is the disclosure direction, consistent with the conservative direction of this module.
 *
 * `CreateWorkflow` and
 * `SaveWorkflow` Two of handler All go first `analyzeScript`(This diagnosis is `analyzeWorkflowScript` of
 * authoring in the group,`!ok` With the diagnosis early return**No submit / not falling**, So one 9005/9006 True is
 * Prevent the submission and preservation run service of `compileOnce`(submit and resume recompilation) only revalidates
 * typecheck / schema / world.run three words, **not included** this
 * diagnosis — so it is not submit on the road
 * Forcing the door, don’t consider it a burden of the structure: the authority of the unique name is always the engine createActor The operation period is heavy.
 */

import ts from "typescript";
import type { CompileDiagnostic, WorkflowProgram } from "../compiler/compile.js";
import type { SiteTable } from "./sites.js";

/** Two words of the same name (sign) 1). 9001 = facade-siting, 9002 = schema, 9003 = world-run, 9004 = phase. */
const DUPLICATE_ACTOR_NAME_CODE = 9005;

/**
 * fan-out Statistical name in the body 2), A single code instead of re-use 9005.
 *
 * Two subjects are the same rule, but**Certainly different**: 9005 Only when static determination of the name appears, 9006 That is intentionally above
 * I think it’s a mistake. Readers need to be able to distinguish them —
 * especially on the analysis side fixture the language:
 * These scripts are never executed, only used to draw the graphic shapes, in which static names + fan-out The combination is**The analyst must be properly processed**
 * The form (`ActorNode.family`, actor Label), so the language must be exempt 9006 and right 9005 Keep it strict.
 * Share one code can only be matched message The distinction of the text, and the distribution of the text according to the erroneous text is prohibited in the warehouse.
 */
export const FANOUT_ACTOR_NAME_CODE = 9006;

/**
 * Not to be written in the form of a non-governmental scripture (`analyzeWorkflowScript` and world.run / phase
 * The period of compilation is set together).
 */
export function collectDuplicateActorNames(
  workflow: WorkflowProgram,
  table: SiteTable,
): CompileDiagnostic[] {
  const diagnostics: CompileDiagnostic[] = [];
  const claimed = new Map<string, ts.CallExpression>();
  // fan-out The body is collected from the site table IterationCandidate (Internal revision of the number methods + for...of of
  // The Circle, and `ActorNode.fanOutId` Find out if the site is down fan-out In the body, the same concept is used.
  const fanOutBodies = new Set<ts.Node>(table.iterations.map((iteration) => iteration.body));
  for (const site of table.actors) {
    // The site table `site.name` here**Not needed**: It will return to the linked name (`const planner = agent()`
    // Remembered "planner"), It is the display label for the graph, not the valid name of the running period. here is the engine will see
    // That value, so read yourself from the truth.
    const name = staticEffectiveName(site.call);
    if (name === undefined || name === "") continue;
    const first = claimed.get(name);
    if (first === undefined) claimed.set(name, site.call);
    const loc = workflow.toScriptLoc(site.call.getStart(workflow.scriptFile));
    // A maximum of one site: fan-out it is more specific (and it is also
    // different from the law) — by element name instead of changing a name,
    // so it takes precedence. Register the name normally, and still report later same-named sites when appropriate.
    if (isInsideFanOut(site.call, fanOutBodies)) {
      diagnostics.push({
        code: FANOUT_ACTOR_NAME_CODE,
        column: loc.column,
        line: loc.line,
        message:
          `this agent(...) runs once per element of a fan-out but its name "${name}" is a fixed ` +
          `string, so every element creates a different actor under the same name — the run ` +
          `fails with DuplicateActorName as soon as the collection holds more than one item. ` +
          `An actor name must be unique within a run: it is the identity key an amended re-run ` +
          `matches its imported cache against. Build a per-element name (\`${name}-\${item}\`), ` +
          `or drop the name — anonymous actors are legal (they just never reuse cached work).`,
      });
      continue;
    }
    if (first === undefined) continue;
    // The diagnosis falls into **the latter** case: the first name to appear is the true one, while the one that gets changed is the later one.
    const firstLoc = workflow.toScriptLoc(first.getStart(workflow.scriptFile));
    diagnostics.push({
      code: DUPLICATE_ACTOR_NAME_CODE,
      column: loc.column,
      line: loc.line,
      message:
        `two actors are named "${name}" (the first is on line ${firstLoc.line}): an actor name ` +
        `must be unique within a run. The name is the identity key an amended re-run matches ` +
        `its imported cache against, and any run can become the predecessor of one, so a ` +
        `repeated name makes that match ambiguous. Give this one its own name, or drop the ` +
        `name entirely — anonymous actors are legal (they just never reuse cached work).`,
    });
  }
  return diagnostics;
}

/**
 * The call name is **lexical**: it falls somewhere in the fan-out from the call itself up to the parent chain (the call can be the body itself:
 * the short form `paths.map((p) => agent("x"))`), and such is the fate of any candidate.
 */
function isInsideFanOut(call: ts.CallExpression, fanOutBodies: ReadonlySet<ts.Node>): boolean {
  for (let node: ts.Node | undefined = call; node !== undefined; node = node.parent) {
    if (fanOutBodies.has(node)) return true;
  }
  return false;
}

/**
 * An `agent(...)` static call has a known **effective name**, otherwise it is undefined (= skipped).
 *
 * Same rule as the engine's `normalizePersona`: `persona.name` wins; a string persona is a
 * system prompt, with no name, nothing to match against, no way to see — rather than give up entirely, it is better to report.
 *
 * The facade's `AgentPersona` **declares no name today**, so scripts never write a persona with a name, and the effective name
 * always falls back to the real name. This case is therefore never triggered now; it only needs to stay in sync with normalizePersona,
 * not for now — once the facade grows a name and this name check is what decides, an actor that renames its persona
 * will be **falsely reported**, and the errors will block a valid script (errors are not free: the engine runs at the bottom).
 */
function staticEffectiveName(call: ts.CallExpression): string | undefined {
  const [nameArg, personaArg] = call.arguments;
  if (personaArg !== undefined && !ts.isStringLiteralLike(personaArg)) {
    if (!ts.isObjectLiteralExpression(personaArg)) return undefined; // Dynamic persona: may carry a name
    for (const property of personaArg.properties) {
      // It may bring into one name, Static is not allowed.
      if (ts.isSpreadAssignment(property)) return undefined;
      // The calculation key (`{ ["na" + "me"]: … }`)It is also not allowed: it**Maybe it is** name. It must be completely abandoned
      // not `continue` — continue will fall back name the truth is the
      // assertion persona no change of name, it was once
      // The wrong direction is the wrong direction (block the legal script).
      if (property.name !== undefined && ts.isComputedPropertyName(property.name)) return undefined;
      if (property.name === undefined || !isNameKey(property.name)) continue;
      if (!ts.isPropertyAssignment(property)) return undefined; // shorthand / Method: Dynamic
      return ts.isStringLiteralLike(property.initializer) ? property.initializer.text : undefined;
    }
    // There is no object literally name, falling back name and the truth.
  }
  return nameArg !== undefined && ts.isStringLiteralLike(nameArg) ? nameArg.text : undefined;
}

/** The character key**static determination**It is `name`(The calculation key in the call point has been completely abandoned, not going here). */
function isNameKey(key: ts.PropertyName): boolean {
  return (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && key.text === "name";
}
