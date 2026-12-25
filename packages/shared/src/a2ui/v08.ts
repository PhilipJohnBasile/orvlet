// A2UI v0.8 messages (specs/a2ui-surfaces.md, "Versions"): surfaceUpdate, dataModelUpdate and
// beginRendering translated to the internal model. Pure.
import { A2UI_MAX_COMPONENTS, type A2uiEntry, type A2uiNote } from "./types.js";
import { A2UI_MAX_MODEL_DEPTH, formatA2uiPointer, isA2uiRecord } from "./values.js";

type Rec = Record<string, unknown>;
const V08_KEYS = ["surfaceUpdate", "dataModelUpdate", "beginRendering", "deleteSurface"] as const;
const LITERALS = ["literalString", "literalNumber", "literalBoolean", "literalArray"] as const;
const MAX_CONTENT_ENTRIES = 200;

interface Ctx {
  problems: string[];
  inits: Array<{ path: string; value: unknown }>;
}

/** A `BoundValue` becomes a literal, `{path}`, or both (the literal initializes the path). */
function bound(value: unknown, path: string, ctx: Ctx): unknown {
  if (value === undefined) return undefined;
  if (!isA2uiRecord(value)) {
    ctx.problems.push(`${path}: must be an object with literalString, literalNumber, literalBoolean, literalArray or path`);
    return undefined;
  }
  for (const key of Object.keys(value)) if (key !== "path" && !(LITERALS as readonly string[]).includes(key)) ctx.problems.push(`${path}.${key}: unknown property`);
  const literal = LITERALS.find((key) => Object.hasOwn(value, key));
  const hasPath = Object.hasOwn(value, "path");
  if (hasPath && typeof value.path !== "string") ctx.problems.push(`${path}.path: must be a string`);
  if (!hasPath) return literal ? value[literal] : undefined;
  if (literal) {
    if (typeof value.path === "string" && value.path.startsWith("/")) ctx.inits.push({ path: value.path, value: value[literal] });
    else ctx.problems.push(`${path}.path: an initial value needs an absolute path`);
  }
  return { path: value.path };
}

function children(value: unknown, path: string, ctx: Ctx): unknown {
  if (!isA2uiRecord(value)) {
    ctx.problems.push(`${path}: must be an object with explicitList or template`);
    return undefined;
  }
  if (Array.isArray(value.explicitList)) return value.explicitList.filter((id): id is string => typeof id === "string");
  const template = value.template;
  if (isA2uiRecord(template) && typeof template.componentId === "string" && typeof template.dataBinding === "string")
    return { componentId: template.componentId, path: template.dataBinding };
  ctx.problems.push(`${path}: needs explicitList (a list of ids) or template {componentId, dataBinding}`);
  return undefined;
}

const keep = (props: Rec, ...keys: string[]) => Object.fromEntries(keys.filter((key) => props[key] !== undefined).map((key) => [key, props[key]]));
const defined = (entries: Rec): Rec => Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined));

const MAPPERS: Record<string, (p: Rec, at: string, c: Ctx) => Rec> = {
  Text: (p, at, c) => defined({ text: bound(p.text, `${at}.text`, c), variant: p.usageHint }),
  Image: (p, at, c) => defined({ url: bound(p.url, `${at}.url`, c), description: bound(p.altText, `${at}.altText`, c), fit: p.fit, variant: p.usageHint }),
  Icon: (p, at, c) => defined({ name: bound(p.name, `${at}.name`, c) }),
  Video: (p, at, c) => defined({ url: bound(p.url, `${at}.url`, c) }),
  AudioPlayer: (p, at, c) => defined({ url: bound(p.url, `${at}.url`, c), description: bound(p.description, `${at}.description`, c) }),
  Row: (p, at, c) => defined({ children: children(p.children, `${at}.children`, c), justify: p.distribution, align: p.alignment }),
  Column: (p, at, c) => defined({ children: children(p.children, `${at}.children`, c), justify: p.distribution, align: p.alignment }),
  List: (p, at, c) => defined({ children: children(p.children, `${at}.children`, c), direction: p.direction, align: p.alignment }),
  Card: (p) => keep(p, "child"),
  Tabs: (p, at, c) => ({
    tabs: (Array.isArray(p.tabItems) ? p.tabItems : []).map((tab, i) =>
      isA2uiRecord(tab) ? { title: bound(tab.title, `${at}.tabItems.${i}.title`, c), child: tab.child } : (c.problems.push(`${at}.tabItems.${i}: must be an object`), {}),
    ),
  }),
  Divider: (p) => keep(p, "axis"),
  Modal: (p) => defined({ trigger: p.entryPointChild, content: p.contentChild }),
  Button: (p, at, c) => {
    const action = isA2uiRecord(p.action) ? p.action : null;
    const context: Rec = {};
    for (const [i, entry] of (Array.isArray(action?.context) ? action.context : []).entries()) {
      if (isA2uiRecord(entry) && entry.value === undefined) c.problems.push(`${at}.action.context.${i}.value: required`);
      else if (isA2uiRecord(entry) && typeof entry.key === "string" && !["__proto__", "constructor", "prototype"].includes(entry.key))
        context[entry.key] = bound(entry.value, `${at}.action.context.${i}.value`, c);
      else c.problems.push(`${at}.action.context.${i}: needs a key and a value`);
    }
    return defined({
      child: p.child,
      variant: p.primary === true ? "primary" : undefined,
      action: action && typeof action.name === "string" ? { event: { name: action.name, context } } : undefined,
    });
  },
  CheckBox: (p, at, c) => defined({ label: bound(p.label, `${at}.label`, c), value: bound(p.value, `${at}.value`, c) }),
  TextField: (p, at, c) =>
    defined({
      label: bound(p.label, `${at}.label`, c),
      value: bound(p.text, `${at}.text`, c),
      variant: p.textFieldType === "date" ? "shortText" : p.textFieldType,
      validationRegexp: p.validationRegexp,
    }),
  DateTimeInput: (p, at, c) => defined({ value: bound(p.value, `${at}.value`, c), enableDate: p.enableDate, enableTime: p.enableTime }),
  MultipleChoice: (p, at, c) => ({
    ...defined({ value: bound(p.selections, `${at}.selections`, c), filterable: p.filterable }),
    variant: p.maxAllowedSelections === 1 ? "mutuallyExclusive" : "multipleSelection",
    displayStyle: p.variant === "chips" ? "chips" : "checkbox",
    options: (Array.isArray(p.options) ? p.options : []).map((option, i) =>
      isA2uiRecord(option) ? { label: bound(option.label, `${at}.options.${i}.label`, c), value: option.value } : (c.problems.push(`${at}.options.${i}: must be an object`), {}),
    ),
  }),
  Slider: (p, at, c) => defined({ label: bound(p.label, `${at}.label`, c), value: bound(p.value, `${at}.value`, c), min: p.minValue, max: p.maxValue }),
};
const RENAMED: Record<string, string> = { MultipleChoice: "ChoicePicker" };

function pointer(path: unknown): string | null {
  if (path === undefined || path === "" || path === "/") return "/";
  if (typeof path !== "string") return null;
  return formatA2uiPointer(path.split("/").filter(Boolean));
}

/** A v0.8 `contents` adjacency list as a JSON value; a map keyed 0..n-1 becomes an array. */
function contentsValue(contents: unknown, at: string, problems: string[], depth = 0): Rec | unknown[] | undefined {
  if (!Array.isArray(contents) || depth > A2UI_MAX_MODEL_DEPTH) {
    problems.push(`${at}: must be a list of {key, value*} entries`);
    return undefined;
  }
  const out: Rec = {};
  for (const [i, entry] of contents.slice(0, MAX_CONTENT_ENTRIES).entries()) {
    const value = entryValue(entry, `${at}.${i}`, problems, depth);
    if (value !== undefined && isA2uiRecord(entry) && typeof entry.key === "string" && !["__proto__", "constructor", "prototype"].includes(entry.key)) out[entry.key] = value.value;
  }
  const keys = Object.keys(out);
  return keys.length > 0 && keys.every((key, i) => key === String(i)) ? keys.map((key) => out[key]) : out;
}

function entryValue(entry: unknown, at: string, problems: string[], depth: number): { value: unknown } | undefined {
  if (!isA2uiRecord(entry) || typeof entry.key !== "string") {
    problems.push(`${at}: needs a string key`);
    return undefined;
  }
  const kinds = ["valueString", "valueNumber", "valueBoolean", "valueMap"].filter((key) => Object.hasOwn(entry, key));
  if (kinds.length !== 1) {
    problems.push(`${at}: needs exactly one of valueString, valueNumber, valueBoolean or valueMap`);
    return undefined;
  }
  if (kinds[0] === "valueMap") {
    const map = contentsValue(entry.valueMap, `${at}.valueMap`, problems, depth + 1);
    return map === undefined ? undefined : { value: map };
  }
  return { value: entry[kinds[0]!] };
}

export function translateV08(message: Rec, index: number, notes: A2uiNote[]): A2uiEntry[] {
  const note = (text: string) => notes.push({ index, message: text });
  const kinds = V08_KEYS.filter((key) => Object.hasOwn(message, key));
  const extra = Object.keys(message).filter((key) => key !== "version" && !(V08_KEYS as readonly string[]).includes(key));
  if (kinds.length !== 1 || extra.length) {
    note(extra.length ? `${extra[0]!.slice(0, 40)}: unknown message key` : "A message has exactly one of surfaceUpdate, dataModelUpdate, beginRendering or deleteSurface.");
    return [];
  }
  const kind = kinds[0]!;
  const body = message[kind];
  if (!isA2uiRecord(body)) {
    note(`${kind}: must be an object`);
    return [];
  }
  const surfaceId = body.surfaceId === undefined ? "default" : body.surfaceId;
  const entry = (internal: Rec): A2uiEntry => ({ index, dialect: "v0.8", message: internal });
  if (kind === "deleteSurface") return [entry({ deleteSurface: { surfaceId } })];
  if (kind === "beginRendering") return [entry({ beginRendering: { surfaceId, root: body.root, catalogId: body.catalogId, implicit: true } })];
  if (kind === "dataModelUpdate") {
    const base = pointer(body.path);
    if (base === null) {
      note("dataModelUpdate.path: must be a string");
      return [];
    }
    const problems: string[] = [];
    const value = contentsValue(body.contents, "dataModelUpdate.contents", problems);
    if (problems.length || value === undefined) {
      note(problems[0] ?? "dataModelUpdate.contents: invalid");
      return [];
    }
    const root = base === "/" ? [] : base.slice(1).split("/");
    const items: Array<[string, unknown]> = Array.isArray(value) ? value.map((item, i) => [String(i), item]) : Object.entries(value);
    return items.map(([key, item]) =>
      entry({ updateDataModel: { surfaceId, path: formatA2uiPointer([...root.map((s) => s.replaceAll("~1", "/").replaceAll("~0", "~")), key]), value: item, implicit: true } }),
    );
  }
  // surfaceUpdate
  if (!Array.isArray(body.components)) {
    note("surfaceUpdate.components: must be a list");
    return [];
  }
  const components: unknown[] = [];
  const inits: Array<{ path: string; value: unknown }> = [];
  for (const [position, raw] of body.components.slice(0, A2UI_MAX_COMPONENTS + 1).entries()) {
    const at = `surfaceUpdate.components.${position}`;
    const names = isA2uiRecord(raw) && isA2uiRecord(raw.component) ? Object.keys(raw.component) : [];
    if (!isA2uiRecord(raw) || typeof raw.id !== "string" || names.length !== 1) {
      note(`${at}${isA2uiRecord(raw) && typeof raw.id === "string" ? ".component: needs exactly one component type" : ".id: needs a string id and a component"}`);
      continue;
    }
    const type = names[0]!;
    const props = (raw.component as Rec)[type];
    if (!isA2uiRecord(props)) {
      note(`${at}.component.${type}: must be an object`);
      continue;
    }
    const ctx: Ctx = { problems: [], inits: [] };
    const mapped = (Object.hasOwn(MAPPERS, type) ? MAPPERS[type]!(props, `${at}.component.${type}`, ctx) : {});
    if (ctx.problems.length) {
      for (const problem of ctx.problems.slice(0, 3)) note(problem);
      continue;
    }
    inits.push(...ctx.inits);
    components.push({ id: raw.id, component: Object.hasOwn(RENAMED, type) ? RENAMED[type] : type, ...mapped });
  }
  const entries = [entry({ updateComponents: { surfaceId, components, implicit: true } })];
  for (const init of inits.slice(0, MAX_CONTENT_ENTRIES)) {
    const path = pointer(init.path);
    if (path) entries.push(entry({ updateDataModel: { surfaceId, path, value: init.value, implicit: true } }));
  }
  return entries;
}
