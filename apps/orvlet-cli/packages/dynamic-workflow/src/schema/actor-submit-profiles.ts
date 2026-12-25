import type { SiteGraph } from "../analysis/types.js";
import { interpret } from "../analysis/interpret.js";
import { projectSiteGraph } from "../analysis/graph.js";
import type { SiteTable } from "../analysis/sites.js";
import type { WorkflowProgram } from "../compiler/compile.js";
import type { AskSpec } from "../engine/types.js";
import { canonicalJson } from "../engine/hash.js";
import type { JsonSchema } from "./types.js";

/**
 * Each actor's site **submit profile**: decides which of the actor's sub-agent meetings receive the `submit_result` tool.
 *
 * - `untyped`: every ask that can fall to this actor is untyped (or it does not ask) → `submit_result` is not registered.
 * - `mono`: the schemas of typed asks that can fall to this actor are **all the same** (canonical JSON equal; untyped asks can
 *   be mixed in) → the tool declaration is `{ result: schema }`; for that actor, cold and crossed asks do not change, so the cache is neutral.
 * - `generic`: more than one typed ask schema → today's generic tool + each ask's schema note.
 *
 * Why compile time rather than run time: tool blocks are rendered at the front of the prompt; once an ask changes schema, it shoots that actor's
 * entire cache as pre-signed. Only "all actor schemas do not change during the lifecycle"
 * can be determined at compile time, so typed tools are free; not judging and returning generic keeps behavior byte-equal.
 */
export type ActorSubmitProfile =
  | { kind: "untyped" }
  | { kind: "mono"; schema: JsonSchema }
  | { kind: "generic" };

/** The absent / undeterminable profile: the actions of today. */
export const GENERIC_SUBMIT_PROFILE: ActorSubmitProfile = { kind: "generic" };

/**
 * Build each actor's site submit profile from the site graph and ask specs. Pure function.
 *
 * **Soundness rule**: the ask→actor link on the site graph may be a set (`SiteNode.actors`). As long as **any one**
 * ask's site actor is empty (the receiver is unknown, and analysis cannot tell which ask it will land on—so the
 * **all** actors are recorded as `generic`. This is intentionally conservative: if a typed ask falls through to an `untyped` child agent,
 * it has no tools to submit, so it can only fail by exhausting nudges; caching less is preferable to removing a tool based on an incomplete graph.
 * Likewise, when one ask's actor has multiple members (receivers in conditional branches), its schema is computed for each member.
 *
 * If askSpecs lacks an ask, return generic as well: the site table and specs come from the same compilation, so the absence can only be
 * a link error; do not guess here (on the engine side this is a MissingAskSpec hard failure; here you just need not add it).
 *
 * Return a profile covering every actor site in `graph.actors`.
 */
export function deriveActorSubmitProfiles(
  graph: SiteGraph,
  askSpecs: ReadonlyMap<string, AskSpec>,
): Map<string, ActorSubmitProfile> {
  const profiles = new Map<string, ActorSubmitProfile>();
  const actorIds = graph.actors.map((actor) => actor.id);

  // For each actor, collected typed schemas are normalized to JSON; schema objects with the same weight (same content) from different asks are synthesized at the site.
  // References may differ while content is the same; compare by content.
  const schemasByActor = new Map<string, Map<string, JsonSchema>>();
  for (const id of actorIds) schemasByActor.set(id, new Map());

  for (const node of graph.nodes) {
    if (node.kind !== "ask") continue;
    const actors = node.actors ?? [];
    const spec = askSpecs.get(node.id);
    if (actors.length === 0 || spec === undefined) {
      for (const id of actorIds) profiles.set(id, GENERIC_SUBMIT_PROFILE);
      return profiles;
    }
    if (!spec.typed) continue;
    const schema = spec.schema as JsonSchema;
    const key = canonicalJson(schema);
    for (const actorId of actors) {
      // The site's actor id must exist in graph.actors; defensively fill an entry instead of silently skipping.
      let bucket = schemasByActor.get(actorId);
      if (bucket === undefined) {
        bucket = new Map();
        schemasByActor.set(actorId, bucket);
      }
      bucket.set(key, schema);
    }
  }

  for (const [actorId, bucket] of schemasByActor) {
    if (bucket.size === 0) profiles.set(actorId, { kind: "untyped" });
    else if (bucket.size === 1)
      profiles.set(actorId, { kind: "mono", schema: [...bucket.values()][0]! });
    else profiles.set(actorId, GENERIC_SUBMIT_PROFILE);
  }
  return profiles;
}

/**
 * Convenience entry for "compile once": on **the same** {@link WorkflowProgram}, build the site tables and synthesize schemas;
 * the site is resolved (analyzeWorkflowScript runs these two steps, then drives the profile run dispatch call route;
 * you don't have to call interpret + projectSiteGraph yourself (neither is exposed by the package).
 */
export function deriveActorSubmitProfilesFor(
  workflow: WorkflowProgram,
  table: SiteTable,
  askSpecs: ReadonlyMap<string, AskSpec>,
): Map<string, ActorSubmitProfile> {
  return deriveActorSubmitProfiles(projectSiteGraph(interpret(workflow, table)), askSpecs);
}
