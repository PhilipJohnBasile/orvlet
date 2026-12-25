import { laneClassOf, type LaneClass, type WorkflowLaneData } from "./types.js";
import { formatNamePattern, type NamePattern } from "./name-pattern.js";

/**
 * The only strategic point of a lane is its name.
 *
 * The site id (`actor#3`) is **identity**: the journal key, the hover title, the head of the question.
 * Showing the name is **presentation**. When the two are mixed, a line appears on the interface called "actor#3" — that is the key
 * when the name is used. The name's source is only one of two: the name written in the script (the original shows that localizing it is the author's word),
 * or the analysis of the localization when the name is not obtained.
 *
 * Why the bottom of the cage should happen when rendering: projections (flow-elements.ts) are memoized pure functions, unrelated to language;
 * the localized document is drowned into the projection, and when the user switches language, the text series becomes an end-to-date text (work zone)/the two roads are not analyzed
 * always rendering when localized, that's why). So the projections only transfer data; the document is formed here.
 */

/**
 * Decide the route for showing the name of all required entries — id excluded: id is an identity, never part of the name.
 * `LaneHead` refers to a Candidate (`LaneRef`); they all take this form, so the two call sites share one strategy.
 */
export interface LaneNaming {
  laneClass: LaneClass;
  /** The name given in the script `agent("planner")`; the analysis does not obtain a literal value when it is absent. */
  name?: string;
  /**
   * When the name is appended (`` agent(`researchers ${i + 1}`) ``), the text at either end of the template around `name`
   * precedes the anonymous part: it conveys more truth than "unnamed agent", rather than the word the author wrote.
   */
  namePattern?: NamePattern;
  /** The 1-based sequence number for anonymous agent lanes when the same graph contains several; absent when it is the only one. */
  anonymousIndex?: number;
}

/**
 * The minimal form of `IntlInstance["formatMessage"]`. As long as this helper does not touch React,
 * it can be a fake formatter strategy itself.
 */
export type LaneNameFormatter = (
  descriptor: { id: string },
  values?: Record<string, string | number>,
) => string;

/** Synthetic lanes are not identified by name: they are "what's running here"; the wording is fixed. */
const NAME_ID_BY_CLASS: Partial<Record<LaneClass, string>> = {
  unresolved: "chat.toolCall.workflow.graph.lane.unresolved",
  workspace: "chat.toolCall.workflow.graph.lane.script",
};

export function laneDisplayName(lane: LaneNaming, formatMessage: LaneNameFormatter): string {
  const classNameId = NAME_ID_BY_CLASS[lane.laneClass];
  if (classNameId !== undefined) return formatMessage({ id: classNameId });
  // The author's own words show that localizing them uses the author's wording.
  if (lane.name !== undefined) return lane.name;
  // The name is inserted: the shape remains the author's wording, so it is not localized either; it only supplies a number that was left out.
  const patterned = formatNamePattern(lane.namePattern);
  if (patterned !== undefined) return patterned;
  // The number only appears when a distinction is necessary: with only one anonymous lane in the picture, "unnamed agent 1" says nothing about the 1.
  return lane.anonymousIndex === undefined
    ? formatMessage({ id: "chat.toolCall.workflow.graph.lane.anonymous" })
    : formatMessage(
        { id: "chat.toolCall.workflow.graph.lane.anonymousIndexed" },
        { index: lane.anonymousIndex },
      );
}

/**
 * Reference to a lane: the identity (`id`) and all the material needed to display the name. **Never display it directly** —
 * anonymous numbering happens only at render time, in `laneDisplayName`; see the doc comment there.
 */
export interface LaneRef extends LaneNaming {
  id: string;
}

/**
 * The 1-based lane number, following lane order, is given to "no name" agent lanes, and only when two or more such lanes are simultaneous:
 * when there is only one anonymous lane, "unnamed agent 1" — the 1 distinguishes no objects, it is only noise.
 *
 * **A lane with a pattern is called a "name"**, not part of this count: it is written on the head: "The researcher…"; adding an anonymous number
 * would only make the lane number and the number of anonymous lanes seen on the picture collide with the named pattern — which is the same as two
 * lanes literally called `"worker"` clashing; there is no new disagreement.
 *
 * The count is language-independent, so it belongs to this layer (and can be monotone); the document itself is formed only at render time.
 */
function anonymousLaneIndexes(lanes: readonly WorkflowLaneData[]): Map<string, number> {
  const anonymous = lanes.filter(
    (lane) =>
      lane.name === undefined &&
      formatNamePattern(lane.namePattern) === undefined &&
      laneClassOf(lane.id) === "agent",
  );
  if (anonymous.length < 2) return new Map();
  return new Map(anonymous.map((lane, index) => [lane.id, index + 1]));
}

/**
 * Lane id → name material (not a display sequence number).
 *
 * Three consumers share this part: the graph list, the step candidate card route, and the transcript example selector.
 * **It must be the source of truth** — anonymous numbers are "Turi's several anonymous lanes", each counted once and differing from one day to the next; the effect shows in the selector
 * as "Unnamed agent 2" where the graph shows "unnamed agent 1".
 *
 * It lives here and not in the project layer (flow-elements.ts), so that consumers need not paint (the underlying mining analysis is a pure function)
 * and need no name material; a React Flow lane has no id. The lane is not an id given by the caller
 * `{id, laneClass}`: future changes such as site specialization should not let the layer below down.
 */
export function laneRefsById(lanes: readonly WorkflowLaneData[]): Map<string, LaneRef> {
  const anonymousIndexes = anonymousLaneIndexes(lanes);
  return new Map(
    lanes.map((lane) => {
      const anonymousIndex = anonymousIndexes.get(lane.id);
      return [
        lane.id,
        {
          id: lane.id,
          laneClass: laneClassOf(lane.id),
          ...(lane.name === undefined ? {} : { name: lane.name }),
          ...(lane.namePattern === undefined ? {} : { namePattern: lane.namePattern }),
          ...(anonymousIndex === undefined ? {} : { anonymousIndex }),
        },
      ];
    }),
  );
}
