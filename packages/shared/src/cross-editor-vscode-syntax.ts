import { isThemeColorValue, type ThemeTokenName, type ThemeTokens } from "./color-themes.js";
import { isRecord, MAX_LISTED_UNSUPPORTED_ITEMS, type CrossEditorThemeReport } from "./cross-editor-translation-core.js";

type SyntaxSlot = Extract<ThemeTokenName, `syntax-${string}`>;
type SyntaxKind = SyntaxSlot extends `syntax-${infer Kind}` ? Kind : never;

// Prefer the longest applicable prefix when two rules describe the same scope.
const TEXTMATE: Record<string, SyntaxKind> = {
  comment: "comment", keyword: "keyword", storage: "keyword", string: "string",
  "string.regexp": "string-special", "constant.character.escape": "string-special",
  "constant.numeric": "value", "constant.language": "value", constant: "constant",
  "variable.other.constant": "constant", "entity.name.constant": "constant",
  "entity.name.type": "type", "entity.name.class": "type", "entity.name.namespace": "type",
  "support.type": "type", "support.class": "type",
  "entity.name.function": "function", "support.function": "function",
  "meta.function-call": "function", "variable.function": "function",
  "variable.other.property": "property", "support.variable.property": "property",
  "entity.other.attribute-name": "property",
  variable: "parameter", "variable.parameter": "parameter",
  "entity.name.tag": "tag", punctuation: "punctuation", meta: "meta",
};

const SEMANTIC: Record<string, SyntaxKind> = {
  comment: "comment", keyword: "keyword", modifier: "keyword",
  string: "string", regexp: "string-special", number: "value", enumMember: "constant",
  type: "type", class: "type", interface: "type", enum: "type", struct: "type",
  typeParameter: "type", namespace: "type",
  function: "function", method: "function", macro: "function",
  property: "property", parameter: "parameter", variable: "parameter",
  operator: "punctuation", decorator: "meta", event: "meta", label: "constant",
};

type Choice = { value: string; from: string; rank: number };
type Slots = Map<ThemeTokenName, Choice>;

function select(
  choices: Slots, token: ThemeTokenName, raw: unknown, from: string, rank: number,
  report: CrossEditorThemeReport,
): boolean {
  if (typeof raw !== "string" || !isThemeColorValue(raw)) {
    report.invalidColors.push({ key: from, value: String(raw).slice(0, 80) });
    return false;
  }
  if (rank <= (choices.get(token)?.rank ?? Infinity)) choices.set(token, { value: raw.trim(), from, rank });
  return true;
}

function reportScopes(report: CrossEditorThemeReport, kind: string, scopes: Set<string>, detail: string) {
  if (scopes.size > 0) report.unsupported.push({
    kind, detail, status: "unsupported", count: scopes.size,
    items: [...scopes].sort().slice(0, MAX_LISTED_UNSUPPORTED_ITEMS),
  });
}

function applyTextMate(
  rules: unknown[], choices: Slots, report: CrossEditorThemeReport, unmapped: Set<string>,
): number {
  let styles = 0;
  for (const rule of rules) {
    if (!isRecord(rule) || !isRecord(rule.settings)) continue;
    const settings = rule.settings;
    const raw = rule.scope;
    const scopes = (Array.isArray(raw) ? raw : [raw])
      .filter((scope): scope is string => typeof scope === "string")
      .flatMap((scope) => scope.split(",").map((part) => part.trim()).filter(Boolean));
    if (settings.fontStyle || (raw !== undefined && settings.background !== undefined)) styles += 1;

    if (raw === undefined) {
      for (const role of ["foreground", "background"] as const) {
        if (settings[role] !== undefined) select(choices, role, settings[role], "tokenColors:(global)", 0, report);
      }
    }
    for (const scope of scopes) {
      const parts = scope.toLowerCase().split(".");
      if (!/^[\w-]+(?:\.[\w-]+)*$/u.test(scope)) {
        unmapped.add(scope);
        continue;
      }
      let kind: SyntaxKind | undefined;
      let rank = 0;
      while (parts.length > 0 && !kind) {
        const prefix = parts.join(".");
        if (Object.hasOwn(TEXTMATE, prefix)) kind = TEXTMATE[prefix];
        else {
          parts.pop();
          rank += 1;
        }
      }
      if (!kind || settings.foreground === undefined
        || !select(choices, `syntax-${kind}`, settings.foreground, `tokenColors:${scope}`, rank, report)) {
        unmapped.add(scope);
      }
    }
  }
  return styles;
}

export function applyVsCodeSyntax(
  layers: readonly Record<string, unknown>[], tokens: ThemeTokens, report: CrossEditorThemeReport,
): void {
  const textMate: Slots = new Map();
  const semantic: Slots = new Map();
  const unmapped = new Set<string>();
  const semanticUnmapped = new Set<string>();
  const flattened = new Set<string>();
  let styles = 0;
  let semanticStyles = 0;
  const semanticEnabled = layers.findLast((layer) => typeof layer.semanticHighlighting === "boolean")
    ?.semanticHighlighting !== false;
  // Merge identical semantic selectors before ranking them. An unqualified selector remains
  // the broad palette representative even if a descendant supplies a language-specific one.
  const semanticRules = new Map<string, unknown>();
  for (const layer of layers) {
    const choices: Slots = new Map();
    if (Array.isArray(layer.tokenColors)) styles += applyTextMate(layer.tokenColors, choices, report, unmapped);
    if (typeof layer.tokenColors === "string") unmapped.add(layer.tokenColors.slice(0, 160));
    for (const [key, choice] of choices) textMate.set(key, choice);
    if (isRecord(layer.semanticTokenColors)) {
      for (const [key, value] of Object.entries(layer.semanticTokenColors)) semanticRules.set(key, value);
    }
  }
  for (const [selector, value] of semanticRules) {
    const base = /^([\w-]+)(?:\.[\w-]+)*(?::[\w+-]+)?$/u.exec(selector)?.[1];
    const kind = base && Object.hasOwn(SEMANTIC, base) ? SEMANTIC[base] : undefined;
    const foreground = isRecord(value) ? value.foreground : value;
    if (isRecord(value) && Object.keys(value).some((key) => key !== "foreground")) semanticStyles += 1;
    if (!semanticEnabled || !kind || foreground === undefined
      || !select(semantic, `syntax-${kind}`, foreground, `semanticTokenColors:${selector}`, base === selector ? 0 : 1, report)) {
      semanticUnmapped.add(selector);
    } else if (base !== selector) {
      flattened.add(selector);
    }
  }

  for (const [key, choice] of [...textMate, ...semantic]) {
    if ((key === "foreground" || key === "background") && tokens[key] !== undefined) {
      report.notes.push(`Workbench colors supply the editor ${key} ahead of the global tokenColors rule.`);
      continue;
    }
    const mappedIndex = report.mapped.findIndex((entry) => entry.token === key);
    if (mappedIndex >= 0) report.mapped.splice(mappedIndex, 1);
    tokens[key] = choice.value;
    report.mapped.push({ token: key, from: choice.from });
  }
  reportScopes(report, "tokenColors", unmapped, "These scopes or external syntax files do not supply a supported Orvlet syntax color.");
  reportScopes(report, "semanticTokenColors", semanticUnmapped, semanticEnabled
    ? "These semantic selectors do not supply a supported Orvlet syntax color."
    : "The theme disables semantic highlighting.");
  if (flattened.size > 0) {
    report.notes.push(`Semantic modifier and language distinctions share their base syntax slots (${[...flattened].slice(0, MAX_LISTED_UNSUPPORTED_ITEMS).join(", ")}).`);
  }
  if (styles + semanticStyles > 0) report.unsupported.push({
    kind: "tokenColorStyles", status: "unsupported", count: styles + semanticStyles,
    detail: "Orvlet keeps its own syntax font styles and per-scope backgrounds.",
  });
}
