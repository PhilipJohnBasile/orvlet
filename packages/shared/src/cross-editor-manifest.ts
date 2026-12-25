/**
 * Cross-editor extension manifest inspection (specs/cross-editor-compatibility.md). Pure: reads a
 * VS Code/Cursor `package.json`, a JetBrains `plugin.xml` or a Nova `extension.json` as data and
 * classifies what it declares. Executes and fetches nothing; foreign executable code is reported
 * as unsupported, never run or converted.
 */
import type { CrossEditorPiece, CrossEditorStatus } from "./cross-editor-translation.js";

const MAX_LISTED_ITEMS = 20;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

const CONTRIBUTION_CLASSES: Record<string, { status: CrossEditorStatus; detail: string }> = {
  themes: {
    status: "translatable",
    detail: "Each declared theme file can be imported in Settings → Appearance → Color theme.",
  },
  keybindings: {
    status: "translatable",
    detail:
      "Bindings for commands with an Orvlet equivalent translate into Orvlet shortcut bindings; the rest are reported per binding.",
  },
  snippets: {
    status: "translatable",
    detail:
      "Each declared snippet file translates into Orvlet clips; constructs clips cannot express are reported per snippet.",
  },
  commands: {
    status: "metadata-only",
    detail:
      "Command titles are listed only; their handlers are extension code Orvlet does not run.",
  },
  menus: {
    status: "metadata-only",
    detail: "Listed only; menu placement belongs to the extension host Orvlet does not provide.",
  },
  views: {
    status: "metadata-only",
    detail: "Listed only; views render through extension code Orvlet does not run.",
  },
  viewsContainers: {
    status: "metadata-only",
    detail: "Listed only; view containers belong to the extension host Orvlet does not provide.",
  },
  languages: {
    status: "translatable",
    detail: "Declared languages give installed grammars their file extensions and names; install them with their grammars from Open VSX (Import from another editor → Open VSX).",
  },
  grammars: {
    status: "translatable",
    detail: "TextMate grammars install as Orvlet syntax grammars (data only, run in an isolated worker) from Open VSX; injection grammars are reported, not installed.",
  },
  configuration: {
    status: "metadata-only",
    detail:
      "Settings schema configures extension code Orvlet does not run; declared defaults are listed below as suggestions for review only and are never written to Orvlet settings.",
  },
  extensionPack: {
    status: "metadata-only",
    detail: "Listed only; the packed extensions are not installed.",
  },
  extensionDependencies: {
    status: "metadata-only",
    detail: "Listed only; dependencies are not resolved or installed.",
  },
  debuggers: {
    status: "unsupported",
    detail: "Debug adapters are executable programs; Orvlet does not run them.",
  },
  taskDefinitions: {
    status: "unsupported",
    detail: "Task providers are extension code; Orvlet does not run them.",
  },
  terminal: {
    status: "unsupported",
    detail: "Terminal profiles from extensions are not supported.",
  },
  iconThemes: {
    status: "translatable",
    detail: "File icon themes with image icons install as Orvlet file-tree icon themes from Open VSX; font-glyph icons are reported, not shown.",
  },
  productIconThemes: {
    status: "unsupported",
    detail: "Product icon themes replace workbench glyphs from an icon font; Orvlet's interface icons are its own and loads no fonts from other editors, so they cannot be applied.",
  },
};

export interface CrossEditorExtensionReport {
  identity: {
    name?: string;
    displayName?: string;
    publisher?: string;
    version?: string;
    license?: string;
    repository?: string;
    enginesVscode?: string;
    /** JetBrains `<id>` / Nova `identifier`. */
    id?: string;
    /** JetBrains `<vendor>`. */
    vendor?: string;
    /** Nova `organization`. */
    organization?: string;
    /** JetBrains `<idea-version since-build>`. */
    sinceBuild?: string;
  };
  pieces: CrossEditorPiece[];
  error?: string;
}

function repositoryOf(record: Record<string, unknown>): string | undefined {
  if (typeof record.repository === "string") return stringField(record, "repository");
  return isRecord(record.repository) ? stringField(record.repository, "url") : undefined;
}

function pieceItems(
  entries: unknown[],
  keyOf: (entry: Record<string, unknown>) => string | undefined,
): string[] {
  const items: string[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const item = keyOf(entry);
    if (item) items.push(item);
    if (items.length >= MAX_LISTED_ITEMS) break;
  }
  return items;
}

const MAX_SUGGESTIONS = 20;

/** Verbatim JSON for a declared default, capped so one manifest cannot flood the report. */
function defaultValueOf(value: unknown): string {
  try {
    return (JSON.stringify(value) ?? "undefined").slice(0, 120);
  } catch {
    return String(value).slice(0, 120);
  }
}

/**
 * Declared `configuration` properties carrying a `default`, as review-only suggestions. The
 * contribution is one object or an array of them, each with a `properties` map. Nothing here is
 * ever written to Orvlet settings: these keys configure the refused extension code.
 */
function configurationSuggestions(declared: unknown): {
  suggestions: { key: string; defaultValue: string }[];
  propertyCount: number;
} {
  const groups = (Array.isArray(declared) ? declared : [declared]).filter(isRecord);
  const suggestions: { key: string; defaultValue: string }[] = [];
  let propertyCount = 0;
  for (const group of groups) {
    if (!isRecord(group.properties)) continue;
    for (const [key, schema] of Object.entries(group.properties)) {
      propertyCount += 1;
      if (isRecord(schema) && "default" in schema && suggestions.length < MAX_SUGGESTIONS)
        suggestions.push({ key, defaultValue: defaultValueOf(schema.default) });
    }
  }
  return { suggestions, propertyCount };
}

/** Classifies a VS Code/Cursor extension `package.json` as data. Executes and fetches nothing. */
export function inspectVsCodeExtensionManifest(value: unknown): CrossEditorExtensionReport {
  if (!isRecord(value))
    return { identity: {}, pieces: [], error: "The manifest is not a JSON object." };
  const identity: CrossEditorExtensionReport["identity"] = {};
  for (const key of ["name", "displayName", "publisher", "version", "license"] as const) {
    const field = stringField(value, key);
    if (field) identity[key] = field;
  }
  const repository = repositoryOf(value);
  if (repository) identity.repository = repository;
  const engines = isRecord(value.engines) ? stringField(value.engines, "vscode") : undefined;
  if (engines) identity.enginesVscode = engines;
  const pieces: CrossEditorPiece[] = [];
  if (stringField(value, "main") || stringField(value, "browser")) {
    pieces.push({
      kind: "main",
      status: "unsupported",
      detail:
        "Extension code is not run, emulated or converted; Orvlet has no VS Code extension host.",
    });
  }
  if (Array.isArray(value.activationEvents) && value.activationEvents.length > 0) {
    pieces.push({
      kind: "activationEvents",
      status: "unsupported",
      detail: "Activation events only matter to extension code Orvlet does not run.",
      count: value.activationEvents.length,
    });
  }
  const contributes = isRecord(value.contributes) ? value.contributes : {};
  for (const kind of Object.keys(contributes).sort()) {
    const declared = contributes[kind];
    const classification = CONTRIBUTION_CLASSES[kind] ?? {
      status: "unsupported" as const,
      detail: "Not a contribution kind Orvlet recognizes; nothing is imported.",
    };
    const piece: CrossEditorPiece = {
      kind,
      status: classification.status,
      detail: classification.detail,
    };
    if (Array.isArray(declared)) {
      piece.count = declared.length;
      if (kind === "themes" || kind === "iconThemes" || kind === "productIconThemes")
        piece.items = pieceItems(
          declared,
          (entry) => stringField(entry, "label") ?? stringField(entry, "id"),
        );
      if (kind === "commands")
        piece.items = pieceItems(declared, (entry) => stringField(entry, "command"));
      if (kind === "keybindings")
        piece.items = pieceItems(declared, (entry) => stringField(entry, "command"));
      if (kind === "languages")
        piece.items = pieceItems(declared, (entry) => stringField(entry, "id"));
      if (kind === "grammars")
        piece.items = pieceItems(
          declared,
          (entry) => stringField(entry, "scopeName") ?? stringField(entry, "language"),
        );
      if (kind === "snippets")
        piece.items = pieceItems(
          declared,
          (entry) => stringField(entry, "path") ?? stringField(entry, "language"),
        );
      if (kind === "extensionPack" || kind === "extensionDependencies")
        piece.items = declared
          .filter((entry): entry is string => typeof entry === "string")
          .slice(0, MAX_LISTED_ITEMS);
    } else if (isRecord(declared) && kind !== "configuration") {
      // Object-shaped contributions (menus, views, viewsContainers): count the declared groups.
      piece.count = Object.keys(declared).length;
      piece.items = Object.keys(declared).sort().slice(0, MAX_LISTED_ITEMS);
    }
    if (kind === "configuration") {
      const { suggestions, propertyCount } = configurationSuggestions(declared);
      piece.count = propertyCount;
      if (suggestions.length > 0) {
        piece.suggestions = suggestions;
        piece.items = suggestions.map((suggestion) => suggestion.key);
        const shown = suggestions
          .slice(0, 5)
          .map((suggestion) => `${suggestion.key} = ${suggestion.defaultValue}`)
          .join("; ");
        const more = suggestions.length > 5 ? `; and ${suggestions.length - 5} more` : "";
        piece.detail = `${classification.detail} Declared defaults (review only): ${shown}${more}.`;
      }
    }
    pieces.push(piece);
  }
  return { identity, pieces };
}

// ------------------------------------------------------------ JetBrains plugin.xml (text scan)

export const JETBRAINS_PLUGIN_XML_MAX_BYTES = 256 * 1024;

function decodeXmlEntities(text: string): string {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

function xmlTagText(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([^<]*)</${tag}>`, "u").exec(xml);
  const value = match?.[1]?.trim();
  return value ? decodeXmlEntities(value) : undefined;
}

function xmlTagAttribute(xml: string, tag: string, attribute: string): string | undefined {
  const match = new RegExp(`<${tag}\\b[^>]*\\b${attribute}="([^"]*)"`, "u").exec(xml);
  const value = match?.[1]?.trim();
  return value ? decodeXmlEntities(value) : undefined;
}

function xmlTagCount(xml: string, pattern: RegExp): number {
  return [...xml.matchAll(pattern)].length;
}

/**
 * Reads a JetBrains `plugin.xml` as text and classifies what it declares. A bounded tag scan, not
 * a plugin loader: executes, resolves and fetches nothing; the plugin's JVM code is unsupported.
 */
export function inspectJetBrainsPluginXml(text: string): CrossEditorExtensionReport {
  if (new TextEncoder().encode(text).byteLength > JETBRAINS_PLUGIN_XML_MAX_BYTES)
    return { identity: {}, pieces: [], error: "The plugin.xml is larger than 256 KiB." };
  const xml = text.replace(/<!--[\s\S]*?-->/gu, " ");
  if (!/<idea-plugin[\s>]/u.test(xml))
    return {
      identity: {},
      pieces: [],
      error: "The document has no <idea-plugin> root, so it is not a JetBrains plugin descriptor.",
    };
  const identity: CrossEditorExtensionReport["identity"] = {};
  const id = xmlTagText(xml, "id");
  if (id) identity.id = id;
  const name = xmlTagText(xml, "name");
  if (name) identity.name = name;
  const version = xmlTagText(xml, "version");
  if (version) identity.version = version;
  const vendor = xmlTagText(xml, "vendor");
  if (vendor) identity.vendor = vendor;
  const sinceBuild = xmlTagAttribute(xml, "idea-version", "since-build");
  if (sinceBuild) identity.sinceBuild = sinceBuild;
  const pieces: CrossEditorPiece[] = [
    {
      kind: "pluginCode",
      status: "unsupported",
      detail:
        "JetBrains plugin code runs on the IntelliJ Platform; Orvlet has no JetBrains plugin runtime and does not run or convert it.",
    },
  ];
  for (const [kind, pattern, detail] of [
    [
      "depends",
      /<depends[\s>]/gu,
      "Declared platform dependencies are listed only; nothing is resolved or installed.",
    ],
    [
      "actions",
      /<action[\s>]/gu,
      "Declared IDE actions are counted only; their handlers are plugin code Orvlet does not run.",
    ],
    [
      "extensions",
      /<extension[\s/>]/gu,
      "Declared platform extensions are counted only; they belong to the IntelliJ Platform Orvlet does not provide.",
    ],
  ] as const) {
    const count = xmlTagCount(xml, pattern);
    if (count > 0) pieces.push({ kind, status: "metadata-only", detail, count });
  }
  const themeCount = xmlTagCount(xml, /themeProvider/gu);
  if (themeCount > 0) {
    pieces.push({
      kind: "themes",
      status: "translatable",
      detail:
        "Each declared .theme.json UI theme file can be imported in Settings → Appearance → Color theme; this descriptor alone converts nothing.",
      count: themeCount,
    });
  }
  return { identity, pieces };
}

// ------------------------------------------------------------ Nova extension.json (data only)

/** Descriptive Nova fields Orvlet recognizes but gives no behavior. */
const NOVA_DESCRIPTIVE_KEYS: ReadonlySet<string> = new Set([
  "identifier",
  "name",
  "organization",
  "version",
  "license",
  "description",
  "categories",
  "repository",
  "homepage",
  "bugs",
  "funding",
  "keywords",
  "tags",
]);

/**
 * Reads a Nova `extension.json` as data and classifies what it declares. Executes, resolves and
 * fetches nothing; Nova extension JavaScript is unsupported, never run or converted.
 */
export function inspectNovaExtensionManifest(value: unknown): CrossEditorExtensionReport {
  if (!isRecord(value))
    return { identity: {}, pieces: [], error: "The manifest is not a JSON object." };
  const identity: CrossEditorExtensionReport["identity"] = {};
  const identifier = stringField(value, "identifier");
  if (identifier) identity.id = identifier;
  for (const key of ["name", "organization", "version", "license"] as const) {
    const field = stringField(value, key);
    if (field) identity[key] = field;
  }
  const repository = repositoryOf(value);
  if (repository) identity.repository = repository;
  const pieces: CrossEditorPiece[] = [];
  if (stringField(value, "main")) {
    pieces.push({
      kind: "main",
      status: "unsupported",
      detail:
        "Nova extension code is not run, emulated or converted; Orvlet has no Nova extension runtime.",
    });
  }
  if (Array.isArray(value.activationEvents) && value.activationEvents.length > 0) {
    pieces.push({
      kind: "activationEvents",
      status: "unsupported",
      detail: "Activation events only matter to extension code Orvlet does not run.",
      count: value.activationEvents.length,
    });
  }
  if (Array.isArray(value.commands)) {
    pieces.push({
      kind: "commands",
      status: "metadata-only",
      detail:
        "Command titles are listed only; their handlers are extension code Orvlet does not run.",
      count: value.commands.length,
      items: pieceItems(value.commands, (entry) => stringField(entry, "command")),
    });
  }
  if (Array.isArray(value.entitlements)) {
    pieces.push({
      kind: "entitlements",
      status: "metadata-only",
      detail:
        "Declared entitlements are listed only; they grant nothing in Orvlet and no permission is carried over.",
      count: value.entitlements.length,
      items: value.entitlements
        .filter((entry): entry is string => typeof entry === "string")
        .slice(0, MAX_LISTED_ITEMS),
    });
  }
  for (const key of Object.keys(value).sort()) {
    if (
      NOVA_DESCRIPTIVE_KEYS.has(key) ||
      key === "main" ||
      key === "activationEvents" ||
      key === "commands" ||
      key === "entitlements"
    )
      continue;
    pieces.push({
      kind: key,
      status: "unsupported",
      detail: "Not a Nova manifest field Orvlet recognizes; nothing is imported.",
    });
  }
  return { identity, pieces };
}
