// ============================================================
// Memory tools: MemoryRecall, MemoryReflect, MemoryRetain, MemoryEdit (specs/agent-memory.md)
// ============================================================
// All four work on the task's project memory folder through the file memory store; the folder is
// resolved per call, so a task whose memory is off gets "unavailable" and nothing is touched. A
// user-configured memory provider is mirrored (retain/forget) and consulted (recall) additively.
// Dates, corrections, deletion and exclusions follow specs/memory-review-corrections.md.

import {
  MEMORY_EDIT_TOOL_NAME,
  MEMORY_RECALL_TOOL_NAME,
  MEMORY_REFLECT_TOOL_NAME,
  MEMORY_RETAIN_TOOL_NAME,
  MemoryEditInputJsonSchema,
  MemoryEditInputSchema,
  MemoryRecallInputJsonSchema,
  MemoryRecallInputSchema,
  MemoryReflectInputJsonSchema,
  MemoryReflectInputSchema,
  MemoryRetainInputJsonSchema,
  MemoryRetainInputSchema,
  type MemoryToolOutput,
} from "@orvlet/contracts";

import { consolidateMemoryStore, type MemoryConsolidationResult } from "../../memory/consolidation-apply.js";
import { isUserApprovedPin, type MemoryRecord } from "../../memory/record.js";
import { addMemoryExclusion, deleteMemories, supersedeMemories } from "../../memory/store-revisions.js";
import { MemoryStoreError } from "../../memory/store.js";
import { parseMemoryEvent, type MemoryEvent } from "../../memory/temporal.js";
import type { ToolEntry, ToolHandler } from "../types.js";
import { contradictedRetainOutput, validateRetainAgainstWorkspace } from "./memory-retain-validation.js";
import { memoryRecallHandler, memoryReflectHandler } from "./memory-tool-read-handlers.js";
import { taskReadBrowserMemory } from "./browser-memory-search.js";
import {
  describeRecord,
  failed,
  memoryEditPermission,
  memoryToolEntry,
  mirrorForget,
  mirrorRetain,
  openScope,
  untrustedWritePermission,
  recordMemoryChange,
  unavailable,
  withProviderWarning,
} from "./memory-tool-support.js";

/** The event of a tool call; dates the calendar does not have are refused. */
function toolEvent(start: string | undefined, end: string | undefined): MemoryEvent | undefined {
  if (start === undefined) {
    if (end !== undefined) throw new MemoryStoreError("Pass eventStart with eventEnd.");
    return undefined;
  }
  const event = parseMemoryEvent(start, end);
  if (!event) throw new MemoryStoreError(`"${start}" is not a date. Use YYYY-MM-DD or an ISO date-time with Z or an offset.`);
  if (end !== undefined && event.end === undefined && end !== start) {
    throw new MemoryStoreError(`"${end}" is not a valid end: use a date or date-time at or after the start.`);
  }
  return event;
}

function pinNote(record: MemoryRecord): string {
  return record.layer === "pinned" && !isUserApprovedPin(record)
    ? " It is pinned by the agent but not approved by the user, so it is not loaded into every request; MemoryEdit pin asks the user."
    : "";
}

/** Browser memory never becomes project memory (specs/browser-memory.md, "Derived memory"). */
function refuseAfterBrowserMemory(context: Parameters<ToolHandler>[1]): MemoryToolOutput | undefined {
  if (!context?.sessionId || !taskReadBrowserMemory(String(context.sessionId))) return undefined;
  return {
    status: "failed",
    text: "This task read browser memory, so it cannot save or change project memory: a memory copied from a page would outlive deleting that page. Start a new task to save memories.",
  } satisfies MemoryToolOutput;
}

const memoryRetainHandler: ToolHandler = async (input, context) => {
  const parsed = MemoryRetainInputSchema.parse(input);
  const refused = refuseAfterBrowserMemory(context);
  if (refused) return refused;
  const scope = await openScope(context);
  if (!scope) return unavailable();
  const supersedes = parsed.supersedes ?? [];
  try {
    const event = toolEvent(parsed.eventStart, parsed.eventEnd);
    const action = supersedes.length > 0 ? "supersede" : "retain";
    const validation = await validateRetainAgainstWorkspace(context, [parsed.description, parsed.content]);
    if (validation?.status === "contradicted") return contradictedRetainOutput(validation);
    return await recordMemoryChange(scope, context, { toolName: MEMORY_RETAIN_TOOL_NAME, action }, async () => {
      const { record, created } = await scope.store.retain({
        ...(parsed.name ? { name: parsed.name } : {}),
        description: parsed.description,
        content: parsed.content,
        ...(parsed.type ? { type: parsed.type } : {}),
        ...(parsed.layer ? { layer: parsed.layer } : {}),
        ...(parsed.salience !== undefined ? { salience: parsed.salience } : {}),
        modelWrite: { sessionId: String(context.sessionId) },
        ...(validation ? { validation: validation.status } : {}),
        // A call that pins only runs after the user approved it (permission memory.pin).
        pinApprovedByUser: parsed.layer === "pinned",
        ...(event ? { event } : {}),
        ...(supersedes.length ? { supersedes } : {}),
        ...(parsed.sensitive?.length ? { sensitive: parsed.sensitive } : {}),
      });
      // A correction replaces the old memories (specs/memory-review-corrections.md); Undo restores them.
      const replaced = supersedes.length ? await supersedeMemories(scope.store, { by: record.name, names: supersedes }) : [];
      let warning = await mirrorRetain(scope, record, context.abortSignal);
      for (const name of supersedes) warning = (await mirrorForget(scope, name, context.abortSignal)) ?? warning;
      const replacedNote = replaced.length
        ? ` It replaces ${supersedes.filter((name) => name !== record.name).join(", ")}, now archived as replaced (Undo or MemoryEdit restore brings them back).`
        : "";
      return withProviderWarning(
        {
          status: "success",
          text: `${created ? "Saved" : "Updated"} memory ${describeRecord(record)} and its MEMORY.md line.${replacedNote}${pinNote(record)}${sensitiveNote(record)}`,
          names: [record.name, ...supersedes.filter((name) => name !== record.name)],
        },
        warning,
      );
    });
  } catch (error) {
    return failed(error, context);
  }
};

function sensitiveNote(record: { sensitive: readonly string[] }): string {
  return record.sensitive.length
    ? ` It concerns a sensitive topic (${record.sensitive.join(", ")}); Settings > Memory lists it for the user to keep or delete.`
    : "";
}

function formatConsolidation(result: MemoryConsolidationResult): string {
  const lines: string[] = [];
  for (const merge of result.merged) lines.push(`Merged ${merge.archived.join(", ")} into ${merge.keep} (originals archived).`);
  if (result.archivedDecayed.length) lines.push(`Archived faded episodic memories: ${result.archivedDecayed.join(", ")}.`);
  if (result.archivedExpired.length) lines.push(`Archived low-value notes (never recalled, idle for a year): ${result.archivedExpired.join(", ")}.`);
  if (result.plan.conflicts.length) {
    lines.push(`Not changed, possibly conflicting: ${result.plan.conflicts.map((conflict) => conflict.names.join(" vs ")).join("; ")}.`);
  }
  if (lines.length === 0) lines.push("Nothing to consolidate.");
  lines.push("Archived memories can be restored with MemoryEdit restore.");
  return lines.join("\n");
}

const memoryEditHandler: ToolHandler = async (input, context) => {
  const parsed = MemoryEditInputSchema.parse(input);
  const scope = await openScope(context);
  if (!scope) return unavailable();
  try {
    // Deletion is permanent and exclusions live in the folder's state: neither has an undo journal.
    if (parsed.action === "delete") return await deleteMemoryPermanently(scope, parsed, context);
    if (parsed.action === "exclude") return await excludeMemoryPhrase(scope, parsed);
    // Removing, excluding, pinning or restoring stays possible; writing new content does not.
    const refused = parsed.action === "update" ? refuseAfterBrowserMemory(context) : undefined;
    if (refused) return refused;
    return await recordMemoryChange(scope, context, { toolName: MEMORY_EDIT_TOOL_NAME, action: parsed.action }, () =>
      applyMemoryEdit(scope, parsed, context),
    );
  } catch (error) {
    return failed(error, context);
  }
};

type MemoryEditScope = NonNullable<Awaited<ReturnType<typeof openScope>>>;
type MemoryEditParsed = ReturnType<typeof MemoryEditInputSchema.parse>;

/** Runs only after the user approved it (permission memory.delete, always asks). */
async function deleteMemoryPermanently(
  scope: MemoryEditScope,
  parsed: MemoryEditParsed,
  context: Parameters<ToolHandler>[1],
): Promise<MemoryToolOutput> {
  if (!parsed.name) return { status: "failed", text: "MemoryEdit delete needs the memory's name." };
  const result = await deleteMemories(scope.store, [parsed.name]);
  if (result.deleted.length === 0) return { status: "failed", text: `There is no memory named "${parsed.name}".` };
  const warning = await mirrorForget(scope, parsed.name, context.abortSignal);
  const stripped = result.strippedFrom.length ? ` Its merged text was removed from ${result.strippedFrom.join(", ")}.` : "";
  return withProviderWarning(
    {
      status: "success",
      text: `Deleted ${parsed.name} permanently with its archived copies, index line, cached vector and undo records.${stripped} It will not be saved again unless the user allows it in Settings → Memory. This cannot be undone.`,
      names: [parsed.name],
    },
    warning,
  );
}

async function excludeMemoryPhrase(scope: MemoryEditScope, parsed: MemoryEditParsed): Promise<MemoryToolOutput> {
  if (!parsed.phrase) return { status: "failed", text: "MemoryEdit exclude needs the phrase the user asked never to remember." };
  const exclusion = await addMemoryExclusion(scope.store, { kind: "phrase", phrase: parsed.phrase });
  const phrase = exclusion.kind === "phrase" ? exclusion.phrase : parsed.phrase;
  return {
    status: "success",
    text: `Memories about "${phrase}" are now hidden from every request and will not be saved. Only the user can remove this in Settings → Memory.`,
  };
}

async function applyMemoryEdit(
  scope: MemoryEditScope,
  parsed: MemoryEditParsed,
  context: Parameters<ToolHandler>[1],
): Promise<MemoryToolOutput> {
  if (parsed.action === "consolidate") {
      const result = await consolidateMemoryStore(scope.store);
      const archivedNames = [...result.merged.flatMap((merge) => merge.archived), ...result.archivedDecayed, ...result.archivedExpired];
      let warning: string | undefined;
      for (const name of archivedNames) warning = (await mirrorForget(scope, name, context.abortSignal)) ?? warning;
      return withProviderWarning({ status: "success", text: formatConsolidation(result), names: archivedNames }, warning);
    }
    if (!parsed.name) return { status: "failed", text: `MemoryEdit ${parsed.action} needs the memory's name.` } satisfies MemoryToolOutput;
    const name = parsed.name;
    switch (parsed.action) {
      case "delete":
      case "exclude":
        // Handled before the undo journal starts (memoryEditHandler).
        return { status: "failed", text: `MemoryEdit ${parsed.action} could not run.` };
      case "forget": {
        const archivedAs = await scope.store.archive(name);
        const warning = await mirrorForget(scope, name, context.abortSignal);
        return withProviderWarning(
          { status: "success", text: `Archived ${name} as archive/${archivedAs}.md and removed its MEMORY.md line. MemoryEdit restore brings it back.`, names: [name] },
          warning,
        );
      }
      case "restore": {
        const record = await scope.store.restore(name);
        const warning = await mirrorRetain(scope, record, context.abortSignal);
        return withProviderWarning({ status: "success", text: `Restored ${describeRecord(record)}.`, names: [record.name] }, warning);
      }
      case "pin":
      case "unpin":
      case "set_layer":
      case "set_salience":
      case "update": {
        const patch =
          parsed.action === "pin"
            ? { layer: "pinned" as const }
            : parsed.action === "unpin"
              ? { layer: "semantic" as const }
              : parsed.action === "set_layer"
                ? parsed.layer
                  ? { layer: parsed.layer }
                  : undefined
                : parsed.action === "set_salience"
                  ? parsed.salience !== undefined
                    ? { salience: parsed.salience }
                    : undefined
                  : {
                      ...(parsed.content ? { body: parsed.content } : {}),
                      ...(parsed.description ? { description: parsed.description } : {}),
                      ...(parsed.type ? { type: parsed.type } : {}),
                      ...(parsed.sensitive?.length ? { sensitive: parsed.sensitive } : {}),
                      ...(parsed.eventStart !== undefined ? { event: toolEvent(parsed.eventStart, parsed.eventEnd) } : {}),
                    };
        if (!patch || Object.keys(patch).length === 0) {
          return { status: "failed", text: `MemoryEdit ${parsed.action} needs ${parsed.action === "set_layer" ? "layer" : parsed.action === "set_salience" ? "salience" : "content, description, type or eventStart"}.` } satisfies MemoryToolOutput;
        }
        const pins = parsed.action === "pin" || (parsed.action === "set_layer" && parsed.layer === "pinned");
        const record = await scope.store.edit(name, {
          ...patch,
          ...(parsed.action === "update" ? { modelWrite: { sessionId: String(context.sessionId) } } : {}),
          // A call that pins only runs after the user approved it (permission memory.pin).
          ...(pins ? { pinApprovedByUser: true } : {}),
        });
        const warning = await mirrorRetain(scope, record, context.abortSignal);
        return withProviderWarning(
          { status: "success", text: `Updated ${describeRecord(record)}.${pinNote(record)}`, names: [record.name] },
          warning,
        );
      }
    }
}

export const memoryRecallToolEntry = memoryToolEntry({
  name: MEMORY_RECALL_TOOL_NAME,
  capability: "Recall saved project memories ranked by relevance and importance",
  description: [
    "Searches the memories saved for this project in earlier sessions and returns the best matches with their full text.",
    "- Use it when earlier preferences, decisions or context may matter and MEMORY.md only names them.",
    "- Pass a few distinctive words. Results are ranked by relevance, importance (salience) and layer; faded episodic memories rank lower.",
    "- mode \"paths\" returns ranked memory file paths with titles and short snippets instead of bodies; open one hit with open=<name> and maxChars to read only the depth you need.",
    "- Recalled notes may be outdated; verify them against the current files.",
  ].join("\n"),
  readOnly: true,
  handler: memoryRecallHandler,
  inputSchema: MemoryRecallInputJsonSchema,
  runtimeInputSchema: MemoryRecallInputSchema,
});

export const memoryReflectToolEntry = memoryToolEntry({
  name: MEMORY_REFLECT_TOOL_NAME,
  capability: "Review saved memories for duplicates, faded entries, conflicts and layers",
  description:
    "Reviews this project's memories: counts per layer and type, near-duplicates that consolidation would merge, faded episodic memories it would archive, and guidance that may conflict. Changes nothing.",
  readOnly: true,
  handler: memoryReflectHandler,
  inputSchema: MemoryReflectInputJsonSchema,
  runtimeInputSchema: MemoryReflectInputSchema,
});

export const memoryRetainToolEntry = memoryToolEntry({
  name: MEMORY_RETAIN_TOOL_NAME,
  capability: "Save or update one project memory",
  description: [
    "Saves one fact to this project's memory (a Markdown file plus its MEMORY.md line) so later sessions can recall it; updates the memory when the name exists.",
    "- One fact per memory. Update an existing memory rather than adding a duplicate.",
    "- For a plan or event, pass eventStart (and eventEnd) as absolute dates; views then show it as upcoming, ongoing or past.",
    "- When the user corrects a saved fact or preference, pass the old memory's name in supersedes instead of keeping both.",
    "- Do not save secrets, what the repository already records, or what only matters to this conversation.",
    "- Never save government ID numbers or financial account numbers. Sensitive topics (health, religion, politics, sexual orientation, race or ethnicity, union membership, criminal history) are saved only when the user turned on Include sensitive topics; pass sensitive when a fact concerns one, and do not retry a refused save.",
  ].join("\n"),
  readOnly: false,
  handler: memoryRetainHandler,
  inputSchema: MemoryRetainInputJsonSchema,
  runtimeInputSchema: MemoryRetainInputSchema,
  resolvePermissionCapability: untrustedWritePermission(
    () => true,
    (input) => (input as { layer?: unknown } | null)?.layer === "pinned",
  ),
});

export const memoryEditToolEntry = memoryToolEntry({
  name: MEMORY_EDIT_TOOL_NAME,
  capability: "Update, pin, forget, restore, consolidate, delete or exclude project memories",
  description: [
    "Changes saved memories: update content or event dates, pin (always in context; asks the user first) or unpin, change layer or salience, forget (moves it to the archive), restore from the archive, or consolidate (merge near-duplicates, archive faded episodic memories).",
    "- delete removes a memory permanently with every copy derived from it; use it only when the user asks to delete, it always asks the user and cannot be undone.",
    "- exclude with a phrase hides and blocks memories about a topic the user asked you never to remember.",
  ].join("\n"),
  readOnly: false,
  handler: memoryEditHandler,
  inputSchema: MemoryEditInputJsonSchema,
  runtimeInputSchema: MemoryEditInputSchema,
  resolvePermissionCapability: memoryEditPermission(),
});

export const memoryToolEntries: readonly ToolEntry[] = [
  memoryRecallToolEntry,
  memoryReflectToolEntry,
  memoryRetainToolEntry,
  memoryEditToolEntry,
];
