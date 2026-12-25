// A2UI messages, surfaces and the basic catalog (specs/a2ui-surfaces.md). Orvlet's own validator
// and reducer for the public specification at https://a2ui.org/ (Apache-2.0); no A2UI code is
// copied. Pure: no I/O, network or DOM.
import { applyA2uiEntries } from "./apply.js";
import { translateA2uiMessages } from "./translate.js";
import {
  A2UI_MAX_ACTION_CONTEXT,
  A2UI_MAX_ACTION_VALUE_CHARS,
  A2UI_MAX_CHECKS,
  A2UI_MAX_MESSAGES,
  A2UI_MAX_COMPONENTS,
  A2UI_MAX_SOURCE_BYTES,
  A2UI_MAX_TEMPLATE_ITEMS,
  a2uiModelBytes,
  type A2uiDocument,
  type A2uiNote,
} from "./types.js";
import {
  A2UI_MAX_MODEL_BYTES,
  a2uiText,
  formatA2uiPointer,
  getA2uiValue,
  isA2uiRecord,
  isBoundedA2uiJson,
  parseA2uiPointer,
  resolveA2uiBoolean,
  resolveA2uiDynamic,
  resolveA2uiPath,
  setA2uiValue,
  type A2uiEvalContext,
  type A2uiJson,
} from "./values.js";

/**
 * The messages of an A2UI source: a JSON array of messages, one message object, or one message per
 * line (JSON Lines). Unparseable lines are noted, not guessed.
 */
export function parseA2uiSource(source: string): { messages: unknown[]; notes: A2uiNote[] } {
  const notes: A2uiNote[] = [];
  if (new TextEncoder().encode(source).byteLength > A2UI_MAX_SOURCE_BYTES)
    return { messages: [], notes: [{ index: null, message: "The A2UI source exceeds the 256 KiB limit." }] };
  const trimmed = source.trim();
  if (!trimmed) return { messages: [], notes: [{ index: null, message: "The A2UI source is empty." }] };
  try {
    const value: unknown = JSON.parse(trimmed);
    if (Array.isArray(value)) return { messages: value, notes };
    if (isA2uiRecord(value)) return { messages: [value], notes };
    return { messages: [], notes: [{ index: null, message: "The A2UI source is not a message or a list of messages." }] };
  } catch {
    // JSON Lines below.
  }
  const messages: unknown[] = [];
  for (const [line, text] of trimmed.split("\n").entries()) {
    if (!text.trim()) continue;
    try {
      messages.push(JSON.parse(text));
    } catch {
      notes.push({ index: null, message: `Line ${line + 1} is not a complete JSON message.` });
    }
  }
  return { messages, notes };
}

/** Strict v0.9 only (kept for callers that must refuse other versions). */
export function applyA2uiMessages(messages: readonly unknown[], initialNotes: readonly A2uiNote[] = []): A2uiDocument {
  return applyA2uiEntries(
    messages.slice(0, A2UI_MAX_MESSAGES).map((message, index) => ({ index, dialect: "v0.9" as const, message: message as Record<string, unknown> })),
    initialNotes,
    messages.length,
  );
}

/** Reads a source in any supported dialect (v0.8, v0.9, v1.0), detecting the version per message. */
export function readA2uiDocument(source: string): A2uiDocument {
  const parsed = parseA2uiSource(source);
  const translated = translateA2uiMessages(parsed.messages, parsed.notes);
  return applyA2uiEntries(translated.entries, translated.notes, parsed.messages.length);
}

/** Layers local edits (pointer → value) over the agent's data model. */
export function withA2uiEdits(model: A2uiJson | undefined, edits: Readonly<Record<string, A2uiJson>>): A2uiJson | undefined {
  let next = model;
  for (const [pointer, value] of Object.entries(edits)) {
    const segments = parseA2uiPointer(pointer);
    if (segments && isBoundedA2uiJson(value)) next = setA2uiValue(next, segments, value);
  }
  return a2uiModelBytes(next) > A2UI_MAX_MODEL_BYTES ? model : next;
}

export interface A2uiChild {
  id: string;
  /** Pointer segments of the template item the child is drawn for. */
  base: readonly string[];
  /** Stable React key. */
  key: string;
}

/** The children a component draws: a list of ids, or one child per item of a bound list. */
export function resolveA2uiChildren(children: unknown, context: A2uiEvalContext): { children: A2uiChild[]; note?: string } {
  if (Array.isArray(children)) {
    const ids = children.filter((id): id is string => typeof id === "string").slice(0, A2UI_MAX_COMPONENTS);
    return { children: ids.map((id, index) => ({ id, base: context.base, key: `${index}:${id}` })) };
  }
  if (isA2uiRecord(children) && typeof children.componentId === "string" && typeof children.path === "string") {
    const segments = resolveA2uiPath(children.path, context.base);
    const list = segments ? getA2uiValue(context.model, segments) : undefined;
    if (!segments || !Array.isArray(list)) return { children: [] };
    const items = list.slice(0, A2UI_MAX_TEMPLATE_ITEMS).map((_, index) => ({
      id: children.componentId as string,
      base: [...segments, String(index)],
      key: `${formatA2uiPointer(segments)}/${index}`,
    }));
    return list.length > A2UI_MAX_TEMPLATE_ITEMS ? { children: items, note: `Only the first ${A2UI_MAX_TEMPLATE_ITEMS} items are shown.` } : { children: items };
  }
  return { children: [] };
}

/** Messages of the checks that fail for the current data model. */
export function failingA2uiChecks(checks: unknown, context: A2uiEvalContext): string[] {
  if (!Array.isArray(checks)) return [];
  return checks
    .slice(0, A2UI_MAX_CHECKS)
    .filter((check): check is { condition: unknown; message: string } => isA2uiRecord(check) && typeof check.message === "string")
    .filter((check) => !resolveA2uiBoolean(check.condition, context))
    .map((check) => check.message.slice(0, 200));
}

/** The pointer a control writes to, from its `{path}` binding; null when the value is not bound. */
export function a2uiBindingPointer(value: unknown, base: readonly string[]): string | null {
  if (!isA2uiRecord(value) || typeof value.path !== "string") return null;
  const segments = resolveA2uiPath(value.path, base);
  return segments ? formatA2uiPointer(segments) : null;
}

export type A2uiActionPlan =
  | { kind: "event"; name: string; context: Array<{ key: string; value: string }> }
  | { kind: "local" }
  | { kind: "unavailable"; reason: string };

/** What pressing a Button would do. Only an event's own resolved context is ever included. */
export function planA2uiAction(action: unknown, context: A2uiEvalContext): A2uiActionPlan {
  if (!isA2uiRecord(action)) return { kind: "unavailable", reason: "This button has no action." };
  if (isA2uiRecord(action.event) && typeof action.event.name === "string" && action.event.name.trim()) {
    const raw = isA2uiRecord(action.event.context) ? Object.entries(action.event.context).slice(0, A2UI_MAX_ACTION_CONTEXT) : [];
    return {
      kind: "event",
      name: action.event.name.trim().slice(0, 120),
      context: raw.map(([key, value]) => ({
        key: key.slice(0, 64),
        value: a2uiText(resolveA2uiDynamic(value, context)).slice(0, A2UI_MAX_ACTION_VALUE_CHARS),
      })),
    };
  }
  if (isA2uiRecord(action.functionCall)) {
    const call = action.functionCall.call;
    return call === "openUrl" || typeof call !== "string"
      ? { kind: "unavailable", reason: "This action is not available in Orvlet." }
      : { kind: "local" };
  }
  return { kind: "unavailable", reason: "This action is not available in Orvlet." };
}

/** Neutralizes text that would start a command or contain link syntax in the draft. */
function draftLine(value: string): string {
  return value.replace(/[\r\n]+/gu, " ").replaceAll("](", "] (").replaceAll("://", ":/ /");
}

/** The editable follow-up draft an event action prepares; the user reviews and sends it. */
export function a2uiActionDraft(input: {
  name: string;
  surfaceId: string;
  componentId: string;
  source: string;
  context: ReadonlyArray<{ key: string; value: string }>;
  /** When set, the draft names the action and call IDs the agent can correlate a response with. */
  actionId?: string;
  callId?: string;
}): string {
  const head = `A2UI action "${draftLine(input.name)}" from surface "${draftLine(input.surfaceId)}" (${draftLine(input.source)}), component "${draftLine(input.componentId)}":`;
  const ids = input.actionId && input.callId ? [`actionId: ${draftLine(input.actionId)}`, `callId: ${draftLine(input.callId)}`] : [];
  return [head, ...ids, ...input.context.map((entry) => `${draftLine(entry.key)}: ${draftLine(entry.value)}`)].join("\n");
}
