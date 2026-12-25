// A2UI v1.0 messages (specs/a2ui-surfaces.md, "Versions"): `@path`/`@call` dynamic values, `@@`
// escapes and single-message surfaces, translated to the internal binding model. Pure.
import { A2UI_MAX_COMPONENTS, type A2uiEntry, type A2uiNote } from "./types.js";
import { A2UI_MAX_MODEL_DEPTH, isA2uiRecord } from "./values.js";

const V1_KEYS = ["createSurface", "updateComponents", "updateDataModel", "deleteSurface", "callRendererFunction", "agentFunctionResponse"] as const;
const COMPONENT_ID = /^[\p{XID_Start}_]\p{XID_Continue}*$/u;
const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Translates one v1.0 dynamic value (or literal) to the internal model. Problems are appended with
 * their field path; the caller refuses the whole component when any exist.
 */
export function normalizeV1Value(value: unknown, path: string, problems: string[], depth = 0): unknown {
  if (depth > A2UI_MAX_MODEL_DEPTH + 8) {
    problems.push(`${path}: nested too deeply`);
    return null;
  }
  if (Array.isArray(value)) return value.map((item, index) => normalizeV1Value(item, `${path}.${index}`, problems, depth + 1));
  if (!isA2uiRecord(value)) return value;
  for (const key of Object.keys(value)) {
    if (/^@([^@]|$)/u.test(key) && key !== "@path" && key !== "@call") problems.push(`${path}.${key}: unknown directive`);
  }
  if (Object.hasOwn(value, "@path")) {
    if (typeof value["@path"] !== "string" || Object.keys(value).length !== 1) problems.push(`${path}.@path: must be the only key and a string`);
    return { path: value["@path"] };
  }
  if (Object.hasOwn(value, "@call")) {
    if (typeof value["@call"] !== "string") problems.push(`${path}.@call: must be a string`);
    const extra = Object.keys(value).filter((key) => key !== "@call" && key !== "args" && key !== "catalogId");
    if (extra.length) problems.push(`${path}.${extra[0]}: not allowed in a function call`);
    const args: Record<string, unknown> = {};
    if (isA2uiRecord(value.args)) for (const [key, arg] of Object.entries(value.args)) args[key] = FORBIDDEN.has(key) ? null : normalizeV1Value(arg, `${path}.args.${key}`, problems, depth + 1);
    else if (value.args !== undefined) problems.push(`${path}.args: must be an object`);
    return typeof value.catalogId === "string" ? { call: value["@call"], args, catalogId: value.catalogId.slice(0, 512) } : { call: value["@call"], args };
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    const name = key.startsWith("@@") ? key.slice(1) : key;
    if (FORBIDDEN.has(name)) {
      problems.push(`${path}.${key}: key not allowed`);
      continue;
    }
    if (/^@([^@]|$)/u.test(key)) continue;
    out[name] = normalizeV1Value(item, `${path}.${key}`, problems, depth + 1);
  }
  return out;
}

/** Validates and normalizes a v1.0 component list; refused components are noted with their field path. */
function v1Components(list: unknown, base: string, index: number, notes: A2uiNote[]): unknown[] | null {
  const note = (message: string) => notes.push({ index, message });
  if (!Array.isArray(list)) {
    note(`${base}: must be a list of components`);
    return null;
  }
  const out: unknown[] = [];
  for (const [position, raw] of list.slice(0, A2UI_MAX_COMPONENTS + 1).entries()) {
    const at = `${base}.${position}`;
    if (!isA2uiRecord(raw) || typeof raw.id !== "string" || !COMPONENT_ID.test(raw.id) || raw.id.length > 128) {
      note(`${at}.id: needs a name of letters, digits and _ that does not start with a digit`);
      continue;
    }
    if (typeof raw.component !== "string" || !raw.component || raw.component.length > 64 || raw.component === "Surface") {
      note(`${at}.component: needs a component name ("Surface" is reserved)`);
      continue;
    }
    if (raw.catalogId !== undefined && (typeof raw.catalogId !== "string" || raw.catalogId.length > 512)) {
      note(`${at}.catalogId: must be a string`);
      continue;
    }
    const problems: string[] = [];
    const component: Record<string, unknown> = { id: raw.id, component: raw.component };
    if (raw.catalogId !== undefined) component.catalogId = raw.catalogId;
    for (const [key, value] of Object.entries(raw)) {
      if (key === "id" || key === "component" || key === "catalogId") continue;
      if (FORBIDDEN.has(key)) problems.push(`${at}.${key}: key not allowed`);
      else component[key] = normalizeV1Value(value, `${at}.${key}`, problems);
    }
    if (problems.length) {
      for (const problem of problems.slice(0, 3)) note(problem);
      continue;
    }
    out.push(component);
  }
  return out;
}

export function translateV1(message: Record<string, unknown>, index: number, notes: A2uiNote[]): A2uiEntry[] {
  const note = (text: string) => notes.push({ index, message: text });
  const kinds = V1_KEYS.filter((key) => Object.hasOwn(message, key));
  const extra = Object.keys(message).filter((key) => key !== "version" && !(V1_KEYS as readonly string[]).includes(key));
  if (kinds.length !== 1 || extra.length) {
    note(extra.length ? `${extra[0]!.slice(0, 40)}: unknown message key` : "A message has exactly one of createSurface, updateComponents, updateDataModel, deleteSurface or callRendererFunction.");
    return [];
  }
  const kind = kinds[0]!;
  const body = message[kind];
  const entry = (internal: Record<string, unknown>): A2uiEntry => ({ index, dialect: "v1.0", message: internal });
  if (!isA2uiRecord(body)) {
    note(`${kind}: must be an object`);
    return [];
  }
  if (kind === "agentFunctionResponse") {
    note("agentFunctionResponse is not used: Orvlet never calls agent functions.");
    return [];
  }
  if (kind === "deleteSurface") return [entry({ deleteSurface: body })];
  if (kind === "updateComponents") {
    const components = v1Components(body.components, "updateComponents.components", index, notes);
    return components ? [entry({ updateComponents: { surfaceId: body.surfaceId, components } })] : [];
  }
  if (kind === "updateDataModel") {
    if (!Object.hasOwn(body, "value")) {
      note("updateDataModel.value: required (use null to remove the key)");
      return [];
    }
    return [entry({ updateDataModel: { surfaceId: body.surfaceId, ...(body.path === undefined ? {} : { path: body.path }), ...(body.value === null ? {} : { value: body.value }) } })];
  }
  if (kind === "callRendererFunction") {
    const call = body.callFunction;
    if (!isA2uiRecord(call) || typeof call["@call"] !== "string" || typeof body.functionCallId !== "string" || typeof call.catalogId !== "string") {
      note("callRendererFunction: needs functionCallId and callFunction {@call, catalogId}");
      return [];
    }
    const problems: string[] = [];
    const args = isA2uiRecord(call.args) ? normalizeV1Value(call.args, "callRendererFunction.callFunction.args", problems) : {};
    if (problems.length) {
      note(problems[0]!);
      return [];
    }
    return [entry({ callRendererFunction: { surfaceId: body.surfaceId, functionCallId: body.functionCallId, call: call["@call"], catalogId: call.catalogId, args } })];
  }
  // createSurface: the surface, then its components and data model.
  const entries = [entry({ createSurface: { surfaceId: body.surfaceId, catalogId: body.catalogId, sendDataModel: body.sendDataModel } })];
  if (body.catalogId !== undefined && typeof body.catalogId !== "string") {
    note("createSurface.catalogId: must be a string");
    return [];
  }
  if (body.components !== undefined) {
    const components = v1Components(body.components, "createSurface.components", index, notes);
    if (components) entries.push(entry({ updateComponents: { surfaceId: body.surfaceId, components } }));
  }
  if (body.dataModel !== undefined) {
    if (isA2uiRecord(body.dataModel)) entries.push(entry({ updateDataModel: { surfaceId: body.surfaceId, value: body.dataModel } }));
    else note("createSurface.dataModel: must be an object");
  }
  return entries;
}
