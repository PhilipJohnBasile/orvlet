import ts from "typescript";
import { FACADE_FILE_NAME } from "./dts.js";

/**
 * world-read registration:
 * **(facade container, member) → op** is the only source of truth: one table, three consumers—`analysis/sites.ts` site collection,
 * `analysis/facade-misuse.ts` facade-siting diagnosis, `lowering/lower.ts` rewriting—adding one
 * world-read primitive is **adding one line**; consumers do not change.
 *
 * ————————————————————————————————————————————————————————————————
 * Why should the key include the **declaration container**, not just the member?
 * ————————————————————————————————————————————————————————————————
 * `git.log` and the top-level `log()` bare name collapse to only two outcomes: either each progress message maps to one
 * world-read site, or the whole `git.log` site is lost—and no site facade calls journal
 * the key, exactly the kind of facade-siting unreliability this rule exists to prevent. facade identity elsewhere was long ago
 * **decided by declaration** (misuse analysis passes the callee symbol, which is not the same), so this is just the same
 * rule applied consistently, not a new rule.
 *
 * op common types are **guided by the table** (see {@link WorldReadOp}): a new line expands Boundary A's op vocabulary,
 * with no need to change a type declaration—this is the common starting point of the single source of truth.
 */

/** One-line registration: one member on the facade container, exposed as one op of Boundary A. */
interface WorldReadRow {
  /** Declaration name of the member's facade container (the `files` in `declare const files: {...}`). */
  readonly container: string;
  /** The member name on the container (the `glob` in `files.glob`). */
  readonly member: string;
  /** Boundary A's op name and member name **need not** be the same: `git.log` → `"git-log"`. */
  readonly op: string;
}

/**
 * The world-read registration language = add a line.
 *
 * The `git.log` entry is why this table exists: its member name and the top-level `log()` name, and here the keyed container,
 * so the two never meet (see the top of this module).
 */
export const WORLD_READ_REGISTRY = [
  { container: "files", member: "glob", op: "glob" },
  { container: "files", member: "read", op: "read" },
  { container: "files", member: "grep", op: "grep" },
  { container: "git", member: "changedFiles", op: "git-changed-files" },
  { container: "git", member: "diff", op: "git-diff" },
  { container: "git", member: "status", op: "git-status" },
  { container: "git", member: "log", op: "git-log" },
  // world.run: journal execution order. Same table, same set.
  // Mechanisms — "difference between 'read' and 'effect'" on the authorized side (compile-time literals), cmd + confirming window and journal of
  // Node type (world-run), not part of the site identity.
  { container: "world", member: "run", op: "run" },
  // world.gate: the step's output is released to the next steps only by a human (specs/workflow-approval-gates.md).
  // Journaled like a read, so a resumed run keeps a release that was already given and never asks again.
  { container: "world", member: "gate", op: "gate" },
  // model.decide: a typed decision with the task's model (specs/typed-decisions.md). Journaled like a
  // read, so a resumed run replays the recorded decision instead of asking again.
  { container: "model", member: "decide", op: "decide" },
  // model.classify: content under a user-defined, versioned policy (specs/content-policy-classification.md).
  { container: "model", member: "classify", op: "classify" },
  // web.fetchReceipts: what this run's actors actually fetched with WebFetch (specs/dynamic-workflows.md,
  // "WebFetch receipts"). Journaled like a read, so a resumed run sees the same receipts.
  { container: "web", member: "fetchReceipts", op: "web-fetch-receipts" },
] as const satisfies readonly WorldReadRow[];

/**
 * Read-only journal of world-read operations. Registering one therefore means adding a row to this expanding op dictionary.
 * Boundary A's `worldRead(siteId, op, args)` and the journal's `inputHash({op, args})` both use it.
 */
export type WorldReadOp = (typeof WORLD_READ_REGISTRY)[number]["op"];

/**
 * Product list: the six members of the `artifact` container
 * → Boundary A's six ops. Registered similarly to world-read but in a different table; this is intentional:
 *
 * Every row of the world-read table ultimately lands on `driver.executeWorldRead`, whose literal meaning is "read"; the two generations of product
 * are one a written store effect (`publishArtifact`) and one not a driver (`declareArtifact`). Mixing them
 * in the same table would misuse the three world-read branches of lowering / the engine, which should stay behind unless it truly is
 * the product's decomposition — and those three places are the ones with the fewest changes in the Gray language.
 *
 * ⚠ Terminology: here artifact is a **user product**, not the layer above the engine's return value.
 */
export interface ArtifactRow {
  /** Declaration of the member facade's container name (always `artifact`). */
  readonly container: "artifact";
  /** The members' names in the container. */
  readonly member: string;
  /** Boundary A's op names are the same as the member names — product members have no `git.log`-style history fiction). */
  readonly op: string;
  /**
   * The membership.`content` The effect ( async, by driver, can be rejected,`preset` It is a statement (synchronization) void,
   * without driver). The ethnic decision lowering Rewrite to `publishArtifact` or `declareArtifact`,
   * Deciding to exceed the nod reject or failRun, So it must and op Live in the same line, not in three places one time.
   */
  readonly family: "content" | "preset";
}

/** Product registration. Adding a product type = adding a row. */
export const ARTIFACT_REGISTRY = [
  { container: "artifact", member: "file", op: "file", family: "content" },
  { container: "artifact", member: "markdown", op: "markdown", family: "content" },
  { container: "artifact", member: "chart", op: "chart", family: "preset" },
  { container: "artifact", member: "table", op: "table", family: "preset" },
  { container: "artifact", member: "metrics", op: "metrics", family: "preset" },
  { container: "artifact", member: "board", op: "board", family: "preset" },
] as const satisfies readonly ArtifactRow[];

/** All products op (Six Members). by the registration, so add a line that is extending the dictionary. */
export type ArtifactOp = (typeof ARTIFACT_REGISTRY)[number]["op"];

/** The content of members op (The effect: async, by driver, return `ArtifactRef`). */
export type ArtifactContentOp = Extract<
  (typeof ARTIFACT_REGISTRY)[number],
  { family: "content" }
>["op"];

/** Prepared members op (Declaration: Sync void, without driver). */
export type ArtifactPresetOp = Extract<
  (typeof ARTIFACT_REGISTRY)[number],
  { family: "preset" }
>["op"];

/**
 * Registration of Question:(container, Members) → The non-product member returns undefined.
 *
 * return**Type of Table Elements**(Not to spread {@link ArtifactRow}): `op` and `family` of unity
 * Type is all driven by this table, and one extension is equal to bringing them back to the table `string`, Site tables and lowering Also followed
 * Losing the division basis.
 */
function artifactRow(
  container: string | undefined,
  member: string,
): (typeof ARTIFACT_REGISTRY)[number] | undefined {
  if (container === undefined) return undefined;
  return ARTIFACT_REGISTRY.find((row) => row.container === container && row.member === member);
}

/** Some of facade symbol The product line (defined according to the declaration container), not the product member undefined. */
export function artifactRowOfSymbol(
  symbol: ts.Symbol | undefined,
): (typeof ARTIFACT_REGISTRY)[number] | undefined {
  const member = facadeMemberOf(symbol);
  if (member === undefined) return undefined;
  return artifactRow(member.container, member.member);
}

/** A product op Which family belong. op It is a record, therefore it is inevitably fate. */
export function artifactFamilyOf(op: ArtifactOp): "content" | "preset" {
  const row = ARTIFACT_REGISTRY.find((candidate) => candidate.op === op);
  if (row === undefined) throw new Error(`unknown artifact op: ${op}`);
  return row.family;
}

/** to be op Whether or not to be a predefined member (declare). Engines and analysts are assigned two completely different paths. */
export function isArtifactPresetOp(op: string): op is ArtifactPresetOp {
  return ARTIFACT_REGISTRY.some((row) => row.op === op && row.family === "preset");
}

/**
 * `ask` The container: No world-read, But the same**Create a site**of facade Members, therefore facade-siting
 * The rule also restricts it (only permitted direct calls)"Which members create sites"There is only one list.
 */
const ASK_MEMBER = { container: "Agent", member: "ask" } as const;

/** The top facade The ones that produce sites in the function (no container).`log` There is no site, therefore not here. */
const SITE_PRODUCING_FUNCTIONS = ["agent", "report"] as const;

/**
 * The top creates a site facade The function name.`sites.ts` The Naked callee Division is divided by it, so"What top function is
 * Create a site"This is just the list.
 *
 * `report` here here,`log` The difference between the two is not the severity**Is there journal Key to**:
 * report There is a line `dwf_node`(by site × ordinal Go to Weight replay), therefore facade-siting The Rules
 * (It must be restricted — once no site report calling is a keyless one
 * journal the record.
 * `log` Without a site, there is nothing to do aliasing and destruction.
 */
type SiteProducingFunction = (typeof SITE_PRODUCING_FUNCTIONS)[number];

/**
 * Some of facade symbol Analyze the site**The top function**(According to the statement, the container must be absent).
 * non- facade symbol, facade container members, and `log` The top-level functions that do not produce the site are returning undefined.
 */
export function siteProducingFunctionOfSymbol(
  symbol: ts.Symbol | undefined,
): SiteProducingFunction | undefined {
  const member = facadeMemberOf(symbol);
  if (member === undefined || member.container !== undefined) return undefined;
  return SITE_PRODUCING_FUNCTIONS.find((name) => name === member.member);
}

/**
 * The top facade in the function**Signs for display**: There is facade Identity, but no site. currently only `phase`.
 *
 * Why it is not {@link SITE_PRODUCING_FUNCTIONS} The answer is: The list is the answer
 * "Which top function generates a site.” `phase` no site id, no journal
 * yes, no host called —
 * lowering Draw it directly `void 0`. Mix it into a list of sites that generate it will allow facade-misuse of pass 2 ("The site was not produced site
 * Direct calling down")Rejecting every legal `phase("gate")`.
 *
 * It is still facade The function declares, so don’t name escape (`const p = phase`)as old facade-misuse of
 * pass 1 refusing — lowering therefore, you can be sure to remove it by
 * the nod identity.
 */
const MARKER_FUNCTIONS = ["phase"] as const;

/** The top display signs facade The function name. by {@link MARKER_FUNCTIONS} Add a sign, add a line. */
type MarkerFunction = (typeof MARKER_FUNCTIONS)[number];

/**
 * Some of facade symbol to analyze**Showing the mark**Top layer function (defined according to the statement: the container must be absent),
 * Not marked undefined. and {@link siteProducingFunctionOfSymbol} Similar, intentionally different tables.
 */
export function markerFunctionOfSymbol(symbol: ts.Symbol | undefined): MarkerFunction | undefined {
  const member = facadeMemberOf(symbol);
  if (member === undefined || member.container !== undefined) return undefined;
  return MARKER_FUNCTIONS.find((name) => name === member.member);
}

/**
 * All of the sites facade The name of the member ( world-read Members + `ask`).**The Naked Name**The list can only be used
 * "First, the name of the candidate, then the identity certificate" the
 * two judgments — not to be used separately as an identity basis (see
 * the top of this module).
 *
 * `git.log` After this collection**contained `"log"`**, and the top `log()` It is not a contradiction, it is not a conflict
 * But why this list is only the key of the candidate proof: the identity must be (container, Members) Or the statement of the analysis,
 * The name itself is not answerable. The only nature that is still
 * dependent is **no two facade container declaration of the same name
 * member** —
 * The collection does not have a container, the remarkable name will make the name that it reflects to become dual ( facade-misuse The diagnosis document will bring it).
 */
export const SITE_MEMBER_NAMES: ReadonlySet<string> = new Set<string>([
  ASK_MEMBER.member,
  ...WORLD_READ_REGISTRY.map((row) => row.member),
  ...ARTIFACT_REGISTRY.map((row) => row.member),
]);

/**
 * Registration of question: (container, members) → op. Container is
 * undefined (the top function is never dead — world-read
 * All is hanging facade on the container object.
 */
function worldReadOp(container: string | undefined, member: string): WorldReadOp | undefined {
  if (container === undefined) return undefined;
  return WORLD_READ_REGISTRY.find((row) => row.container === container && row.member === member)
    ?.op;
}

/**
 * (container, Members) to create a site facade Called by ( world-read, The product,`Agent.ask`, or the top
 * `agent`/`report`).
 *
 * Products are here, and `report` The same reason: they have journal The key (`artifact#N` × ordinal),
 * And once without a site publishing is a line without a key journal
 * recorded — that is exactly facade-siting the rules are to be prevented.
 */
export function isSiteProducing(container: string | undefined, member: string): boolean {
  if (container === undefined) return SITE_PRODUCING_FUNCTIONS.some((name) => name === member);
  if (container === ASK_MEMBER.container && member === ASK_MEMBER.member) return true;
  if (artifactRow(container, member) !== undefined) return true;
  return worldReadOp(container, member) !== undefined;
}

/**
 * a facade The statement belongs to**The container name**: `declare const files: { glob(...) }` of `glob` → `"files"`,
 * `declare interface Agent { ask(...) }` of `ask` → `"Agent"`, The top `declare function agent()` →
 * undefined (No containers )
 *
 * Implementation: Members’ statement is type of literal volume/One in the interface method/property signature, This way to go up
 * VariableDeclaration (const container or InterfaceDeclaration / TypeAliasDeclaration (Name of type container)
 * Take his name. Only recognize it facade `.d.ts` declaration in —
 * screenshots customized with the same name members undefined.
 */
export function facadeContainerOf(declaration: ts.Node | undefined): string | undefined {
  if (declaration === undefined) return undefined;
  if (declaration.getSourceFile().fileName !== FACADE_FILE_NAME) return undefined;
  for (let node: ts.Node | undefined = declaration.parent; node !== undefined; node = node.parent) {
    if (ts.isVariableDeclaration(node)) {
      return ts.isIdentifier(node.name) ? node.name.text : undefined;
    }
    if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return node.name.text;
    if (ts.isSourceFile(node)) return undefined;
  }
  return undefined;
}

/**
 * a facade symbol of (container, Members) The identity. symbol No statement falls facade `.d.ts` within the scope;
 * The container is analyzed from the statement upward (top layer) facade Function without container facade symbol → undefined.
 */
function facadeMemberOf(
  symbol: ts.Symbol | undefined,
): { container: string | undefined; member: string } | undefined {
  const declaration = symbol?.declarations?.find(
    (decl) => decl.getSourceFile().fileName === FACADE_FILE_NAME,
  );
  if (declaration === undefined || symbol === undefined) return undefined;
  return { container: facadeContainerOf(declaration), member: symbol.name };
}

/** Some of facade symbol to analyze world-read op (According to the statement of the container), not world-read and undefined. */
export function worldReadOpOfSymbol(symbol: ts.Symbol | undefined): WorldReadOp | undefined {
  const member = facadeMemberOf(symbol);
  if (member === undefined) return undefined;
  return worldReadOp(member.container, member.member);
}
