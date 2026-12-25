/* eslint-disable max-lines -- one fail-closed analyzer; splitting the allowlists from the walker makes review of the security boundary harder. */
// ============================================================
// Browser site cell analyzer
// ============================================================
//
// A `mcp__node_repl__js` cell is arbitrary Node code and the node_repl VM is not a security
// boundary (host-realm objects expose `.constructor` and friends). A per-site approval must
// therefore never approve arbitrary code. This pure analyzer decides whether a cell is provably a
// browser-only step on exactly one http(s) origin. It is fail-closed: every syntax node type,
// every free identifier and every accessed property name must be on an allowlist, and anything
// the analyzer does not understand makes the cell ineligible (the normal approval prompt).
// See specs/browser-use.md, "Per-site approval scope".

import { parseModule, type ESTree } from "meriyah";

/** Tool name of the node_repl `js` tool that runs every Browser Use step. */
export const NODE_REPL_JS_TOOL_NAME = "mcp__node_repl__js";

export type BrowserSiteCellInspection =
  | {
      ok: true;
      urlOrigins: ReadonlySet<string>;
      navigates: boolean;
      /** The literal URLs passed to navigation members, exactly as written (specs/url-provenance-admission.md). */
      navigationUrls: ReadonlySet<string>;
      /** Absolute paths of the `file:` URLs the cell names (project files, row 1771); never part of a site grant. */
      fileUrls: ReadonlySet<string>;
      /** Literal text the cell types, fills, selects or answers into the page (specs/url-provenance-admission.md). */
      enteredTexts: ReadonlySet<string>;
      /**
       * Every literal entry in source order, duplicates kept (a key press counts as the character it
       * types; named keys such as Enter and shortcuts with Control or Meta type nothing and are left out).
       */
      enteredSequence: readonly string[];
      /** The cell enters a value that is not a literal (built from expressions), so it cannot be checked. */
      dynamicEntry: boolean;
    }
  | { ok: false; reason: string };

export type BrowserSiteCellVerdict =
  | { eligible: true; origin: string }
  | { eligible: false; reason: string };

/**
 * Normalizes a URL or origin to its http(s) origin (scheme, host and port). Returns undefined for
 * anything that is not an absolute http or https URL.
 */
export function browserSiteOriginOf(value: string | undefined): string | undefined {
  if (!value) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (!url.hostname) return undefined;
  return url.origin;
}

/** Host (hostname plus a non-default port) shown to the user for an origin. */
export function browserSiteHostOf(origin: string): string | undefined {
  const normalized = browserSiteOriginOf(origin);
  return normalized ? new URL(normalized).host : undefined;
}

/** Reads the `code` string of a node_repl `js` tool input. */
export function readNodeReplCellCode(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const code = (input as Record<string, unknown>).code;
  return typeof code === "string" && code.trim().length > 0 ? code : undefined;
}

/**
 * Decides whether `code` is eligible for a site grant on `origin`. `lastTabOrigin` is the task's
 * last known browser tab origin; it must equal `origin` unless the cell itself navigates there.
 */
export function analyzeBrowserSiteCell(
  code: string,
  input: { origin: string; lastTabOrigin?: string },
): BrowserSiteCellVerdict {
  const origin = browserSiteOriginOf(input.origin);
  if (!origin) return { eligible: false, reason: "The site origin is not an http(s) origin" };
  const inspection = inspectBrowserSiteCell(code);
  if (!inspection.ok) return { eligible: false, reason: inspection.reason };
  return eligibilityFor(inspection, origin, input.lastTabOrigin);
}

/**
 * The project files a cell opens (row 1771): the absolute paths of its `file:` URLs when the cell is
 * a browser-only step that navigates to local files and names no http(s) site; undefined otherwise
 * (not provably browser-only, another origin, or no file). The caller decides whether they lie in
 * the project.
 */
export function browserLocalFilesOfCell(code: string): string[] | undefined {
  const inspection = inspectBrowserSiteCell(code);
  if (!inspection.ok || inspection.fileUrls.size === 0 || inspection.urlOrigins.size > 0 || !inspection.navigates) return undefined;
  return [...inspection.fileUrls];
}

/**
 * The single origin a site grant could cover for this cell, or undefined. The origin comes from
 * the cell's URL literals, or from the last known tab origin when the cell has none, and the cell
 * must be eligible for it.
 */
export function resolveBrowserSiteCandidate(
  code: string,
  lastTabOrigin?: string,
): string | undefined {
  const inspection = inspectBrowserSiteCell(code);
  if (!inspection.ok) return undefined;
  let candidate: string | undefined;
  if (inspection.urlOrigins.size === 1) {
    candidate = [...inspection.urlOrigins][0];
  } else if (inspection.urlOrigins.size === 0) {
    candidate = browserSiteOriginOf(lastTabOrigin);
  }
  if (!candidate) return undefined;
  return eligibilityFor(inspection, candidate, lastTabOrigin).eligible ? candidate : undefined;
}

function eligibilityFor(
  inspection: Extract<BrowserSiteCellInspection, { ok: true }>,
  origin: string,
  lastTabOrigin: string | undefined,
): BrowserSiteCellVerdict {
  if (inspection.fileUrls.size > 0) return { eligible: false, reason: "The cell opens local files" };
  for (const urlOrigin of inspection.urlOrigins) {
    if (urlOrigin !== origin) {
      return { eligible: false, reason: `The cell refers to another site (${urlOrigin})` };
    }
  }
  if (!inspection.navigates && browserSiteOriginOf(lastTabOrigin) !== origin) {
    return {
      eligible: false,
      reason: "The cell does not navigate to the site and the current tab is not on it",
    };
  }
  return { eligible: true, origin };
}

// -----------------------------------------------
// Allowlists and denylists
// -----------------------------------------------

/** Free identifiers a site-granted cell may read. Everything else must be declared in the cell. */
const ALLOWED_GLOBALS = new Set([
  "agent",
  "nodeRepl",
  "console",
  "JSON",
  "Math",
  "Promise",
  "Date",
  "RegExp",
  "String",
  "Number",
  "Boolean",
  "Array",
  "Map",
  "Set",
  "Error",
  "TypeError",
  "RangeError",
  "URL",
  "URLSearchParams",
  "undefined",
  "NaN",
  "Infinity",
  "isNaN",
  "isFinite",
  "parseInt",
  "parseFloat",
  "encodeURIComponent",
  "decodeURIComponent",
  "encodeURI",
  "decodeURI",
]);

/**
 * Names that are never allowed anywhere (bindings, references, object keys): Node and module
 * access, code generation, reflection, prototype and stack-trace escape hatches, timers and
 * network primitives outside the browser.
 */
const FORBIDDEN_NAMES = new Set([
  "require",
  "process",
  "module",
  "exports",
  "global",
  "globalThis",
  "importModule",
  "eval",
  "Function",
  "AsyncFunction",
  "GeneratorFunction",
  "Reflect",
  "Proxy",
  "Object",
  "Symbol",
  "WebAssembly",
  "SharedArrayBuffer",
  "Atomics",
  "WeakRef",
  "FinalizationRegistry",
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "Buffer",
  "child_process",
  "setTimeout",
  "setInterval",
  "setImmediate",
  "clearTimeout",
  "clearInterval",
  "clearImmediate",
  "queueMicrotask",
  "structuredClone",
  "constructor",
  "prototype",
  "arguments",
  "caller",
  "callee",
  "getPrototypeOf",
  "setPrototypeOf",
  "defineProperty",
  "defineProperties",
  "getOwnPropertyDescriptor",
  "getOwnPropertyDescriptors",
  "getOwnPropertyNames",
  "prepareStackTrace",
  "captureStackTrace",
  "stackTraceLimit",
  "getThis",
  "getFunction",
  "requestMeta",
  "emitStructuredResult",
  "setResponseMeta",
]);

/**
 * Property names a site-granted cell may read or call. Browser API members that reach outside the
 * page (page scripts, uploads, downloads, recordings, the user's own tabs and history, raw tabs,
 * history navigation) are deliberately absent, as are Node-facing `nodeRepl` members.
 */
/**
 * Page-provided WebMCP tools (specs/browser-webmcp-row973.md): allowed only in the private-path
 * proof, so a WebMCP cell reaches the normal node_repl approval instead of being refused as an
 * unprovable path. They never make a cell eligible for a per-site grant: invoking a page tool may
 * change accounts or submit information.
 */
const PRIVATE_PATH_ONLY_MEMBERS = new Set(["webmcp", "listTools", "executeTool", "tools", "supported", "result"]);

const ALLOWED_MEMBERS = new Set([
  // agent.browsers / Browser / Tabs
  "browsers",
  "documentation",
  "get",
  "list",
  "getDefault",
  "getForUrl",
  "open",
  "browserId",
  "capabilities",
  "tabs",
  "nameSession",
  "selected",
  "new",
  "finalize",
  // Tab
  "id",
  "goto",
  "navigate",
  "reload",
  "close",
  "url",
  "title",
  "getState",
  "screenshot",
  // tab.outline(): the bounded structural observation (specs/browser-use.md, "Structure-first page
  // observation"), a read of the same snapshot data, with its options.
  "outline",
  "maxItems",
  "maxChars",
  "viewportOnly",
  "getJsDialog",
  "setViewportSize",
  "viewportSize",
  "markDeliverable",
  "markHandoff",
  // A zero-secret request: Main shows the user a masked prompt and returns only an outcome
  // (specs/browser-credential-fill-v153-row1376.md). No grant or permission mode answers it.
  "requestCredentialFill",
  // Console and network logs are page reads; the broker verifies the tab's origin first.
  "consoleMessages",
  "networkRequests",
  "responseBody",
  // ...and the data fields of their results.
  "requestId",
  "resourceType",
  "status",
  "statusText",
  "mimeType",
  "failed",
  "errorText",
  "durationMs",
  "bodyAvailable",
  "timestamp",
  "level",
  "text",
  "lineNumber",
  "body",
  "truncated",
  "cua",
  "dom_cua",
  "playwright",
  // Playwright API, frame locators and locators
  "domSnapshot",
  "elementInfo",
  "elementScreenshot",
  "frameLocator",
  "getByLabel",
  "getByPlaceholder",
  "getByRole",
  "getByTestId",
  "getByText",
  "locator",
  "waitForLoadState",
  "waitForTimeout",
  "waitForURL",
  "all",
  "allTextContents",
  "and",
  "check",
  "click",
  "count",
  "dblclick",
  "fill",
  "filter",
  "first",
  "getAttribute",
  "hover",
  "innerText",
  "isEnabled",
  "isVisible",
  "last",
  "nth",
  "or",
  "press",
  "selectOption",
  "setChecked",
  "textContent",
  "type",
  "uncheck",
  "waitFor",
  // CUA and DOM CUA
  "double_click",
  "drag",
  "keypress",
  "move",
  "scroll",
  "get_visible_dom",
  // JavaScript dialogs
  "accept",
  "dismiss",
  // nodeRepl output
  "write",
  "emitImage",
  // console
  "log",
  "info",
  "warn",
  "error",
  "debug",
  // JSON, Math, Date, Promise, Array, Number
  "stringify",
  "parse",
  "min",
  "max",
  "round",
  "floor",
  "ceil",
  "abs",
  "now",
  "toISOString",
  "getTime",
  "allSettled",
  "race",
  "resolve",
  "reject",
  "then",
  "catch",
  "finally",
  "from",
  "isArray",
  "isInteger",
  "length",
  "map",
  "find",
  "findIndex",
  "some",
  "every",
  "forEach",
  "includes",
  "indexOf",
  "join",
  "slice",
  "push",
  "pop",
  "shift",
  "unshift",
  "concat",
  "reverse",
  "sort",
  "flat",
  "flatMap",
  "reduce",
  "at",
  "entries",
  "keys",
  "values",
  "has",
  "set",
  "add",
  "delete",
  "size",
  // Strings and regular expressions
  "trim",
  "trimStart",
  "trimEnd",
  "split",
  "toLowerCase",
  "toUpperCase",
  "startsWith",
  "endsWith",
  "replace",
  "replaceAll",
  "match",
  "test",
  "padStart",
  "padEnd",
  "substring",
  "charAt",
  "repeat",
  "localeCompare",
  "toString",
  "toFixed",
  // Errors and URLs
  "message",
  "name",
  "stack",
  "code",
  "href",
  "origin",
  "host",
  "hostname",
  "pathname",
  "search",
  "hash",
  "protocol",
  "port",
  "searchParams",
  // Common result fields
  "ok",
  "state",
  "tab",
  "text",
  "value",
  "role",
  "label",
  "checked",
  "disabled",
  "visible",
  "active",
  "width",
  "height",
  "x",
  "y",
  "status",
  "result",
  "items",
  "nodes",
  "children",
]);

/** Members that enter text into a page (form fills, typing, choices, dialog answers, key presses). */
const DATA_ENTRY_MEMBERS = new Set(["fill", "type", "selectOption", "accept", "press", "keypress"]);
/** Entry members whose strings are keys (`press("Shift+A")`, `keypress({ keys: ["S", "E"] })`). */
const KEY_ENTRY_MEMBERS = new Set(["press", "keypress"]);

/** Key names that type no character (lower-cased). Shift only changes case; it types nothing itself. */
const NON_TEXT_KEYS = new Set([
  "enter", "return", "tab", "escape", "esc", "backspace", "delete", "del", "insert", "home", "end",
  "pageup", "pagedown", "arrowup", "arrowdown", "arrowleft", "arrowright", "up", "down", "left", "right",
  "shift", "shiftleft", "shiftright", "capslock", "numlock", "scrolllock", "printscreen", "pause",
  "contextmenu", "space", "f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12",
]);
/** Modifiers that make a combination a shortcut rather than typed text. Alt and Option still type characters. */
const SHORTCUT_MODIFIERS = new Set([
  "control", "ctrl", "controlleft", "controlright", "meta", "metaleft", "metaright", "cmd", "command",
  "super", "win", "controlormeta",
]);

/** Splits a Playwright key combination ("Shift+A", "Control++", "+") into its keys. */
function splitKeyCombination(value: string): string[] {
  if (value.length <= 1) return [value];
  const keys: string[] = [];
  for (const part of value.split("+")) {
    if (part) keys.push(part);
    else if (keys.at(-1) !== "+") keys.push("+");
  }
  return keys;
}

/** Main keys that paste the clipboard with Control or Meta (`Meta+V`, `Control+Shift+V`), lower-cased. */
const PASTE_KEYS = new Set(["v", "keyv"]);

/**
 * Whether a key combination pastes the clipboard: Control or Meta with V, or Shift+Insert. A paste
 * enters text Orvlet cannot read (a command could have put anything on the clipboard), so it counts
 * as a computed entry (specs/url-provenance-admission.md).
 */
function isPasteCombination(keys: readonly string[]): boolean {
  const lower = keys.map((key) => key.trim().toLowerCase());
  if (lower.includes("shift") && lower.includes("insert")) return true;
  return lower.some((key) => SHORTCUT_MODIFIERS.has(key)) && lower.some((key) => PASTE_KEYS.has(key));
}

/** The characters a key combination types, or "" when it types none (a named key or a shortcut). */
function keyCombinationText(keys: readonly string[]): string {
  if (keys.some((key) => SHORTCUT_MODIFIERS.has(key.trim().toLowerCase()))) return "";
  return keys.map((key) => {
    const lower = key.trim().toLowerCase();
    if (NON_TEXT_KEYS.has(lower)) return "";
    const named = /^(?:key([a-z])|digit(\d)|numpad(\d))$/iu.exec(key.trim());
    if (named) return named[1] ?? named[2] ?? named[3] ?? "";
    return key;
  }).join("");
}

/** Members that navigate or select a page by URL; they must be called directly with a literal URL. */
const NAVIGATION_MEMBERS = new Set(["goto", "navigate", "open", "new", "getForUrl", "waitForURL"]);
/** Navigation members that may be called without a URL (open a blank tab). */
const NAVIGATION_MEMBERS_WITHOUT_URL = new Set(["open", "new"]);
/** Navigation members that actually load a page (as opposed to selecting or waiting). */
const LOADING_NAVIGATION_MEMBERS = new Set(["goto", "navigate", "open", "new"]);

const URL_LIKE_SCHEMES = new Set([
  "http",
  "https",
  "ftp",
  "file",
  "data",
  "blob",
  "javascript",
  "vbscript",
  "about",
  "chrome",
  "chrome-extension",
  "devtools",
  "view-source",
  "filesystem",
  "ws",
  "wss",
  "mailto",
  "node",
]);

function isForbiddenName(name: string): boolean {
  return FORBIDDEN_NAMES.has(name) || name.startsWith("__");
}

/**
 * The absolute path of a `file:///…` URL (no host, no NUL), or undefined for anything else. A query
 * or fragment is ignored: the page is the file.
 */
export function fileUrlPath(value: string): string | undefined {
  if (!/^\s*file:/iu.test(value)) return undefined;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== "file:" || (url.hostname !== "" && url.hostname !== "localhost")) return undefined;
  try {
    const path = decodeURIComponent(url.pathname);
    return path.includes("\0") || !path.startsWith("/") ? undefined : path;
  } catch {
    return undefined;
  }
}

function isUrlLike(value: string): boolean {
  if (value.includes("://")) return true;
  if (/^\s*\/\//u.test(value)) return true;
  const scheme = /^\s*([a-z][a-z0-9+.-]*):/iu.exec(value)?.[1]?.toLowerCase();
  return scheme !== undefined && URL_LIKE_SCHEMES.has(scheme);
}

// -----------------------------------------------
// Inspection
// -----------------------------------------------

class Ineligible extends Error {}

function fail(reason: string): never {
  throw new Ineligible(reason);
}

class Scope {
  readonly names = new Set<string>();
  constructor(readonly parent?: Scope) {}

  has(name: string): boolean {
    return this.names.has(name) || (this.parent?.has(name) ?? false);
  }
}

type Node = ESTree.Node;
type AnyNode = Node & Record<string, unknown>;

/** Pure structural inspection of a cell. Does not depend on any grant or tab state. */
export function inspectBrowserSiteCell(code: string): BrowserSiteCellInspection {
  return inspectBrowserCell(code, false);
}

/** Host-path proof only; page predicates still require ordinary high-risk approval, never a site grant. */
export function inspectBrowserPrivatePathCell(code: string): BrowserSiteCellInspection {
  return inspectBrowserCell(code, true);
}

function inspectBrowserCell(code: string, privatePathOnly: boolean): BrowserSiteCellInspection {
  let program: ESTree.Program;
  try {
    program = parseModule(code, { next: true });
  } catch {
    return { ok: false, reason: "The cell does not parse as a module" };
  }
  try {
    const inspector = new CellInspector(privatePathOnly);
    inspector.inspectProgram(program);
    return {
      ok: true,
      urlOrigins: inspector.urlOrigins,
      navigates: inspector.navigates,
      navigationUrls: inspector.navigationUrls,
      fileUrls: inspector.fileUrls,
      enteredTexts: inspector.enteredTexts,
      enteredSequence: inspector.enteredSequence,
      dynamicEntry: inspector.dynamicEntry,
    };
  } catch (error) {
    if (error instanceof Ineligible) return { ok: false, reason: error.message };
    throw error;
  }
}

class CellInspector {
  readonly urlOrigins = new Set<string>();
  readonly navigationUrls = new Set<string>();
  readonly fileUrls = new Set<string>();
  readonly enteredTexts = new Set<string>();
  readonly enteredSequence: string[] = [];
  dynamicEntry = false;
  navigates = false;
  private reserved = new Set<string>();

  constructor(private readonly privatePathOnly: boolean) {}

  inspectProgram(program: ESTree.Program): void {
    const body = program.body as Node[];
    const prologueLength = this.matchBootstrapPrologue(body);
    const rest = body.slice(prologueLength);
    const scope = new Scope();
    this.declareFunctionScope(rest, scope);
    for (const statement of rest) this.statement(statement, scope);
  }

  // ---------- bootstrap prologue ----------

  /**
   * Recognizes the standard bootstrap prologue from the control-browser skill by shape, so a
   * cell may import the browser client without granting general Node access. Its bindings are
   * reserved and cannot be referenced by the rest of the cell. Returns the prologue length.
   */
  private matchBootstrapPrologue(body: Node[]): number {
    let rootName: string | undefined;
    let clientUrlName: string | undefined;
    const imported = new Set<string>();
    const seen = new Set<string>();
    let index = 0;
    for (; index < body.length; index += 1) {
      const statement = body[index] as AnyNode;
      const kind = this.prologueStatementKind(statement, {
        rootName,
        clientUrlName,
        imported,
      });
      if (!kind || seen.has(kind.id)) break;
      seen.add(kind.id);
      if (kind.id === "root") rootName = kind.binding;
      if (kind.id === "clientUrl") clientUrlName = kind.binding;
      if (kind.id === "join" || kind.id === "pathToFileURL" || kind.id === "setup") {
        imported.add(kind.binding!);
      }
      if (kind.binding) this.reserved.add(kind.binding);
    }
    return index;
  }

  private prologueStatementKind(
    statement: AnyNode,
    state: { rootName?: string; clientUrlName?: string; imported: Set<string> },
  ): { id: string; binding?: string } | undefined {
    if (statement.type === "VariableDeclaration") {
      const declaration = statement as unknown as ESTree.VariableDeclaration;
      if (declaration.kind !== "const" || declaration.declarations.length !== 1) return undefined;
      const declarator = declaration.declarations[0]!;
      const id = declarator.id as AnyNode;
      const init = declarator.init as AnyNode | null;
      if (!init) return undefined;
      if (id.type === "Identifier") {
        const name = String(id.name);
        if (isForbiddenName(name)) return undefined;
        // const root = process.env.ORVLET_PLUGIN_ROOT;
        if (!state.rootName && isStaticMemberChain(init, ["process", "env", "ORVLET_PLUGIN_ROOT"])) {
          return { id: "root", binding: name };
        }
        // const clientUrl = pathToFileURL(join(root, "scripts", "browser-client.mjs")).href;
        if (
          state.rootName &&
          state.imported.has("join") &&
          state.imported.has("pathToFileURL") &&
          isClientUrlExpression(init, state.rootName)
        ) {
          return { id: "clientUrl", binding: name };
        }
        return undefined;
      }
      // const { join } = await import("node:path"); and friends
      const single = singleShorthandPatternName(id);
      if (!single || init.type !== "AwaitExpression") return undefined;
      const importExpression = init.argument as AnyNode;
      if (importExpression?.type !== "ImportExpression") return undefined;
      const source = importExpression.source as AnyNode;
      if (importExpression.options) return undefined;
      if (single === "join" && isStringLiteral(source, "node:path")) {
        return { id: "join", binding: "join" };
      }
      if (single === "pathToFileURL" && isStringLiteral(source, "node:url")) {
        return { id: "pathToFileURL", binding: "pathToFileURL" };
      }
      if (
        single === "setupBrowserRuntime" &&
        state.clientUrlName &&
        source.type === "Identifier" &&
        source.name === state.clientUrlName
      ) {
        return { id: "setup", binding: "setupBrowserRuntime" };
      }
      return undefined;
    }
    // if (!root) { throw new Error("..."); }
    if (statement.type === "IfStatement" && state.rootName) {
      const test = statement.test as AnyNode;
      if (statement.alternate) return undefined;
      if (
        test.type !== "UnaryExpression" ||
        test.operator !== "!" ||
        (test.argument as AnyNode).type !== "Identifier" ||
        (test.argument as AnyNode).name !== state.rootName
      ) {
        return undefined;
      }
      let consequent = statement.consequent as AnyNode;
      if (consequent.type === "BlockStatement") {
        const inner = consequent.body as AnyNode[];
        if (inner.length !== 1) return undefined;
        consequent = inner[0]!;
      }
      if (consequent.type !== "ThrowStatement") return undefined;
      const thrown = consequent.argument as AnyNode;
      if (
        thrown.type !== "NewExpression" ||
        (thrown.callee as AnyNode).type !== "Identifier" ||
        (thrown.callee as AnyNode).name !== "Error" ||
        !(thrown.arguments as AnyNode[]).every((argument) => isStringLiteral(argument))
      ) {
        return undefined;
      }
      return { id: "rootGuard" };
    }
    // await setupBrowserRuntime({ globals: globalThis });
    if (statement.type === "ExpressionStatement" && state.imported.has("setupBrowserRuntime")) {
      const expression = statement.expression as AnyNode;
      if (expression.type !== "AwaitExpression") return undefined;
      const call = expression.argument as AnyNode;
      if (
        call.type !== "CallExpression" ||
        (call.callee as AnyNode).type !== "Identifier" ||
        (call.callee as AnyNode).name !== "setupBrowserRuntime"
      ) {
        return undefined;
      }
      const args = call.arguments as AnyNode[];
      if (args.length !== 1 || args[0]!.type !== "ObjectExpression") return undefined;
      const properties = args[0]!.properties as AnyNode[];
      if (properties.length !== 1) return undefined;
      const property = properties[0]!;
      if (
        property.type !== "Property" ||
        property.computed ||
        property.kind !== "init" ||
        (property.key as AnyNode).type !== "Identifier" ||
        (property.key as AnyNode).name !== "globals" ||
        (property.value as AnyNode).type !== "Identifier" ||
        (property.value as AnyNode).name !== "globalThis"
      ) {
        return undefined;
      }
      return { id: "setupCall" };
    }
    return undefined;
  }

  // ---------- scopes ----------

  private declareFunctionScope(statements: Node[], scope: Scope): void {
    for (const statement of statements) this.hoistVarNames(statement as AnyNode, scope);
    this.declareBlockScope(statements, scope);
  }

  private declareBlockScope(statements: Node[], scope: Scope): void {
    for (const statement of statements) {
      const node = statement as AnyNode;
      if (node.type === "VariableDeclaration") {
        for (const declarator of (node as unknown as ESTree.VariableDeclaration).declarations) {
          this.bindPatternNames(declarator.id as AnyNode, scope);
        }
      } else if (node.type === "FunctionDeclaration" && node.id) {
        this.bindName(String((node.id as AnyNode).name), scope);
      }
    }
  }

  /** var declarations are function scoped; collect them without crossing function boundaries. */
  private hoistVarNames(node: AnyNode | null | undefined, scope: Scope): void {
    if (!node || typeof node !== "object") return;
    if (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression"
    ) {
      return;
    }
    if (node.type === "VariableDeclaration" && node.kind === "var") {
      for (const declarator of (node as unknown as ESTree.VariableDeclaration).declarations) {
        this.bindPatternNames(declarator.id as AnyNode, scope);
      }
    }
    for (const key of Object.keys(node)) {
      if (key === "type") continue;
      const value = node[key];
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item && typeof item === "object" && "type" in item) {
            this.hoistVarNames(item as AnyNode, scope);
          }
        }
      } else if (value && typeof value === "object" && "type" in value) {
        this.hoistVarNames(value as AnyNode, scope);
      }
    }
  }

  private bindPatternNames(pattern: AnyNode | null, scope: Scope): void {
    if (!pattern) return;
    switch (pattern.type) {
      case "Identifier":
        this.bindName(String(pattern.name), scope);
        return;
      case "ObjectPattern":
        for (const property of pattern.properties as AnyNode[]) {
          this.bindPatternNames(
            (property.type === "RestElement" ? property.argument : property.value) as AnyNode,
            scope,
          );
        }
        return;
      case "ArrayPattern":
        for (const element of pattern.elements as Array<AnyNode | null>) {
          this.bindPatternNames(element, scope);
        }
        return;
      case "AssignmentPattern":
        this.bindPatternNames(pattern.left as AnyNode, scope);
        return;
      case "RestElement":
        this.bindPatternNames(pattern.argument as AnyNode, scope);
        return;
      default:
        fail(`Unsupported binding pattern: ${pattern.type}`);
    }
  }

  private bindName(name: string, scope: Scope): void {
    if (isForbiddenName(name)) fail(`The cell declares a forbidden name: ${name}`);
    if (this.reserved.has(name)) fail(`The cell redeclares a bootstrap binding: ${name}`);
    scope.names.add(name);
  }

  // ---------- statements ----------

  private statements(statements: Node[], scope: Scope): void {
    for (const statement of statements) this.statement(statement, scope);
  }

  private statement(node: Node, scope: Scope): void {
    const n = node as AnyNode;
    switch (n.type) {
      case "ExpressionStatement":
        this.expression(n.expression as AnyNode, scope);
        return;
      case "VariableDeclaration":
        for (const declarator of (n as unknown as ESTree.VariableDeclaration).declarations) {
          this.pattern(declarator.id as AnyNode, scope, "bind");
          if (declarator.init) this.expression(declarator.init as AnyNode, scope);
        }
        return;
      case "FunctionDeclaration":
        this.functionNode(n, scope);
        return;
      case "BlockStatement": {
        const inner = new Scope(scope);
        this.declareBlockScope(n.body as Node[], inner);
        this.statements(n.body as Node[], inner);
        return;
      }
      case "IfStatement":
        this.expression(n.test as AnyNode, scope);
        this.statement(n.consequent as Node, scope);
        if (n.alternate) this.statement(n.alternate as Node, scope);
        return;
      case "ForStatement": {
        const inner = new Scope(scope);
        const init = n.init as AnyNode | null;
        if (init?.type === "VariableDeclaration") {
          this.declareBlockScope([init], inner);
          this.statement(init, inner);
        } else if (init) {
          this.expression(init, inner);
        }
        if (n.test) this.expression(n.test as AnyNode, inner);
        if (n.update) this.expression(n.update as AnyNode, inner);
        this.statement(n.body as Node, inner);
        return;
      }
      case "ForInStatement":
      case "ForOfStatement": {
        const inner = new Scope(scope);
        const left = n.left as AnyNode;
        this.expression(n.right as AnyNode, scope);
        if (left.type === "VariableDeclaration") {
          this.declareBlockScope([left], inner);
          for (const declarator of (left as unknown as ESTree.VariableDeclaration).declarations) {
            this.pattern(declarator.id as AnyNode, inner, "bind");
          }
        } else {
          this.pattern(left, inner, "assign");
        }
        this.statement(n.body as Node, inner);
        return;
      }
      case "WhileStatement":
      case "DoWhileStatement":
        this.expression(n.test as AnyNode, scope);
        this.statement(n.body as Node, scope);
        return;
      case "ReturnStatement":
      case "ThrowStatement":
        if (n.argument) this.expression(n.argument as AnyNode, scope);
        return;
      case "TryStatement": {
        this.statement(n.block as Node, scope);
        const handler = n.handler as AnyNode | null;
        if (handler) {
          const inner = new Scope(scope);
          if (handler.param) {
            this.bindPatternNames(handler.param as AnyNode, inner);
            this.pattern(handler.param as AnyNode, inner, "bind");
          }
          this.statement(handler.body as Node, inner);
        }
        if (n.finalizer) this.statement(n.finalizer as Node, scope);
        return;
      }
      case "SwitchStatement": {
        this.expression(n.discriminant as AnyNode, scope);
        const inner = new Scope(scope);
        const cases = n.cases as AnyNode[];
        this.declareBlockScope(
          cases.flatMap((switchCase) => switchCase.consequent as Node[]),
          inner,
        );
        for (const switchCase of cases) {
          if (switchCase.test) this.expression(switchCase.test as AnyNode, inner);
          this.statements(switchCase.consequent as Node[], inner);
        }
        return;
      }
      case "LabeledStatement":
        this.statement(n.body as Node, scope);
        return;
      case "BreakStatement":
      case "ContinueStatement":
      case "EmptyStatement":
        return;
      default:
        fail(`Unsupported statement: ${n.type}`);
    }
  }

  private functionNode(n: AnyNode, scope: Scope): void {
    const inner = new Scope(scope);
    if (n.type === "FunctionExpression" && n.id) this.bindName(String((n.id as AnyNode).name), inner);
    for (const param of n.params as AnyNode[]) this.bindPatternNames(param, inner);
    for (const param of n.params as AnyNode[]) this.pattern(param, inner, "bind");
    const body = n.body as AnyNode;
    if (body.type === "BlockStatement") {
      this.declareFunctionScope(body.body as Node[], inner);
      this.statements(body.body as Node[], inner);
    } else {
      this.expression(body, inner);
    }
  }

  // ---------- patterns ----------

  private pattern(node: AnyNode, scope: Scope, mode: "bind" | "assign"): void {
    switch (node.type) {
      case "Identifier": {
        const name = String(node.name);
        if (mode === "bind") {
          if (isForbiddenName(name)) fail(`The cell declares a forbidden name: ${name}`);
          if (this.reserved.has(name)) fail(`The cell redeclares a bootstrap binding: ${name}`);
        } else {
          this.reference(name, scope);
        }
        return;
      }
      case "MemberExpression":
        if (mode === "bind") fail("Unsupported binding pattern: MemberExpression");
        if (this.privatePathOnly && !node.computed && (node.property as AnyNode).type === "Identifier" &&
          (node.property as AnyNode).name === "generation") fail("Browser generation is readonly");
        this.member(node, scope, false);
        return;
      case "ObjectPattern":
        for (const property of node.properties as AnyNode[]) {
          if (property.type === "RestElement") {
            this.pattern(property.argument as AnyNode, scope, mode);
            continue;
          }
          if (property.computed) fail("Computed destructuring keys are not allowed");
          const key = propertyKeyName(property.key as AnyNode);
          if (key === undefined || !ALLOWED_MEMBERS.has(key) || NAVIGATION_MEMBERS.has(key)) {
            fail(`The cell reads a property that is not allowed: ${key ?? "?"}`);
          }
          this.pattern(property.value as AnyNode, scope, mode);
        }
        return;
      case "ArrayPattern":
        for (const element of node.elements as Array<AnyNode | null>) {
          if (element) this.pattern(element, scope, mode);
        }
        return;
      case "AssignmentPattern":
        this.pattern(node.left as AnyNode, scope, mode);
        this.expression(node.right as AnyNode, scope);
        return;
      case "RestElement":
        this.pattern(node.argument as AnyNode, scope, mode);
        return;
      default:
        fail(`Unsupported pattern: ${node.type}`);
    }
  }

  // ---------- expressions ----------

  private reference(name: string, scope: Scope): void {
    if (isForbiddenName(name)) fail(`The cell uses a forbidden name: ${name}`);
    if (this.reserved.has(name)) fail(`The cell uses a bootstrap binding: ${name}`);
    if (scope.has(name) || ALLOWED_GLOBALS.has(name)) return;
    fail(`The cell uses an unknown global: ${name}`);
  }

  private expression(node: AnyNode, scope: Scope): void {
    if (this.privatePathOnly && this.isBoundedAwaitedDelay(node)) return;
    switch (node.type) {
      case "Identifier":
        this.reference(String(node.name), scope);
        return;
      case "Literal":
        if (typeof node.value === "string") this.stringValue(node.value);
        return;
      case "TemplateLiteral":
        this.templateLiteral(node, scope);
        return;
      case "ArrayExpression":
        for (const element of node.elements as Array<AnyNode | null>) {
          if (element) this.expression(element, scope);
        }
        return;
      case "ObjectExpression":
        for (const property of node.properties as AnyNode[]) {
          if (property.type === "SpreadElement") {
            this.expression(property.argument as AnyNode, scope);
            continue;
          }
          if (property.computed) fail("Computed object keys are not allowed");
          const key = propertyKeyName(property.key as AnyNode);
          if (key === undefined || isForbiddenName(key)) {
            fail(`The cell defines a forbidden key: ${key ?? "?"}`);
          }
          const value = property.value as AnyNode;
          if (property.method || property.kind === "get" || property.kind === "set") {
            this.functionNode(value, scope);
          } else {
            this.expression(value, scope);
          }
        }
        return;
      case "SpreadElement":
        this.expression(node.argument as AnyNode, scope);
        return;
      case "UnaryExpression":
      case "AwaitExpression":
        this.expression(node.argument as AnyNode, scope);
        return;
      case "YieldExpression":
        if (node.argument) this.expression(node.argument as AnyNode, scope);
        return;
      case "UpdateExpression":
        this.pattern(node.argument as AnyNode, scope, "assign");
        return;
      case "BinaryExpression":
      case "LogicalExpression":
        this.expression(node.left as AnyNode, scope);
        this.expression(node.right as AnyNode, scope);
        return;
      case "AssignmentExpression":
        this.pattern(node.left as AnyNode, scope, "assign");
        this.expression(node.right as AnyNode, scope);
        return;
      case "ConditionalExpression":
        this.expression(node.test as AnyNode, scope);
        this.expression(node.consequent as AnyNode, scope);
        this.expression(node.alternate as AnyNode, scope);
        return;
      case "SequenceExpression":
        for (const expression of node.expressions as AnyNode[]) this.expression(expression, scope);
        return;
      case "ChainExpression":
        this.expression(node.expression as AnyNode, scope);
        return;
      case "MemberExpression":
        this.member(node, scope, false);
        return;
      case "CallExpression":
        this.call(node, scope);
        return;
      case "NewExpression":
        this.expression(node.callee as AnyNode, scope);
        for (const argument of node.arguments as AnyNode[]) this.expression(argument, scope);
        return;
      case "ArrowFunctionExpression":
      case "FunctionExpression":
        this.functionNode(node, scope);
        return;
      default:
        // ThisExpression, Super, ImportExpression, MetaProperty, classes, tagged templates and
        // anything unknown are not provably browser-only.
        fail(`Unsupported expression: ${node.type}`);
    }
  }

  private isBoundedAwaitedDelay(node: AnyNode): boolean {
    if (node.type !== "AwaitExpression") return false;
    const promise = node.argument as AnyNode;
    if (promise.type !== "NewExpression" || (promise.callee as AnyNode).type !== "Identifier" ||
      (promise.callee as AnyNode).name !== "Promise") return false;
    const args = promise.arguments as AnyNode[];
    if (args.length !== 1) return false;
    const callback = args[0]!;
    if (callback.type !== "ArrowFunctionExpression" || callback.async || callback.generator ||
      (callback.params as AnyNode[]).length !== 1) return false;
    const parameter = (callback.params as AnyNode[])[0]!;
    if (parameter.type !== "Identifier" || isForbiddenName(String(parameter.name)) ||
      this.reserved.has(String(parameter.name))) return false;
    const timer = callback.body as AnyNode;
    if (timer.type !== "CallExpression" || timer.optional ||
      (timer.callee as AnyNode).type !== "Identifier" || (timer.callee as AnyNode).name !== "setTimeout") return false;
    const timerArgs = timer.arguments as AnyNode[];
    if (timerArgs.length !== 2 || timerArgs[0]!.type !== "Identifier" ||
      timerArgs[0]!.name !== parameter.name) return false;
    const delay = timerArgs[1]!;
    return delay.type === "Literal" && typeof delay.value === "number" &&
      Number.isInteger(delay.value) && delay.value >= 1 && delay.value <= 1000;
  }

  private member(node: AnyNode, scope: Scope, asCallee: boolean): void {
    this.expression(node.object as AnyNode, scope);
    const property = node.property as AnyNode;
    if (node.computed) {
      if (property.type === "Literal" && typeof property.value === "number") return;
      fail("Computed property access is only allowed with a numeric index");
    }
    if (property.type !== "Identifier") fail(`Unsupported property: ${property.type}`);
    const name = String(property.name);
    const pagePredicate = this.privatePathOnly && (name === "verify" || name === "evaluate");
    const generationRead = this.privatePathOnly && name === "generation" && !asCallee;
    const webMcp = this.privatePathOnly && PRIVATE_PATH_ONLY_MEMBERS.has(name);
    if (!ALLOWED_MEMBERS.has(name) && !(pagePredicate && asCallee) && !generationRead && !webMcp) {
      fail(`The cell uses a property that is not allowed: ${name}`);
    }
    if (NAVIGATION_MEMBERS.has(name) && !asCallee) {
      fail(`Navigation member ${name} must be called directly`);
    }
  }

  private call(node: AnyNode, scope: Scope): void {
    const callee = node.callee as AnyNode;
    const args = node.arguments as AnyNode[];
    if (callee.type === "MemberExpression") {
      if (this.privatePathOnly && this.inspectUserTabCall(callee, args, scope)) return;
      this.member(callee, scope, true);
      const name =
        !callee.computed && (callee.property as AnyNode).type === "Identifier"
          ? String((callee.property as AnyNode).name)
          : undefined;
      if (this.privatePathOnly && (name === "verify" || name === "evaluate")) {
        const arity = name === "verify" ? 2 : 1;
        if (args.length !== arity || !args.every((argument) =>
          argument.type === "Literal" && typeof argument.value === "string" && argument.value.trim(),
        )) {
          fail(`${name} requires exactly ${arity} nonempty literal string arguments`);
        }
      }
      if (name && NAVIGATION_MEMBERS.has(name)) this.navigationArguments(name, args);
      if (name && DATA_ENTRY_MEMBERS.has(name)) this.entryArguments(args, KEY_ENTRY_MEMBERS.has(name));
    } else {
      this.expression(callee, scope);
    }
    for (const argument of args) this.expression(argument, scope);
  }

  private inspectUserTabCall(callee: AnyNode, args: AnyNode[], scope: Scope): boolean {
    if (callee.computed || callee.optional || (callee.property as AnyNode).type !== "Identifier") return false;
    const name = String((callee.property as AnyNode).name);
    if (name !== "openTabs" && name !== "claimTab") return false;
    const user = callee.object as AnyNode;
    if (user.type !== "MemberExpression" || user.computed || user.optional ||
      (user.property as AnyNode).type !== "Identifier" || (user.property as AnyNode).name !== "user") return false;
    this.expression(user.object as AnyNode, scope);
    if (name === "openTabs" ? args.length !== 0 : args.length !== 1 ||
      args[0]!.type !== "Literal" || typeof args[0]!.value !== "string" || !args[0]!.value.trim()) {
      fail(`${name} requires ${name === "openTabs" ? "no arguments" : "one nonempty literal tab ID"}`);
    }
    for (const argument of args) this.expression(argument, scope);
    return true;
  }

  /**
   * Text the cell enters into a page: literal strings are recorded, including the string fields of
   * option objects (`type({ text })`, `selectOption({ label })`, `keypress({ keys })`); anything built
   * is unprovable. Numbers and booleans (delays, indexes, flags) carry no text.
   */
  private entryArguments(args: AnyNode[], keys: boolean): void {
    for (const argument of args) this.entryValue(argument, keys, 0);
  }

  private entryValue(node: AnyNode | null, keys: boolean, depth: number): void {
    if (!node) return;
    if (depth > 4) {
      this.dynamicEntry = true;
      return;
    }
    if (node.type === "Literal" && typeof node.value !== "string") return;
    if (node.type === "ArrayExpression") {
      const elements = node.elements as Array<AnyNode | null>;
      // A literal array of keys is one combination (`keypress({ keys: ["CTRL", "A"] })`).
      if (keys && elements.every((element) => element && staticString(element) !== undefined)) {
        const combination = elements.map((element) => staticString(element!)!);
        if (isPasteCombination(combination)) this.dynamicEntry = true;
        this.addEntry(keyCombinationText(combination));
        return;
      }
      for (const element of elements) this.entryValue(element, keys, depth + 1);
      return;
    }
    if (node.type === "ObjectExpression") {
      for (const property of node.properties as AnyNode[]) {
        if (property.type !== "Property" || property.computed || property.kind !== "init") {
          this.dynamicEntry = true;
          continue;
        }
        this.entryValue(property.value as AnyNode, keys, depth + 1);
      }
      return;
    }
    const text = staticString(node);
    if (text === undefined) this.dynamicEntry = true;
    else if (keys) {
      const combination = splitKeyCombination(text);
      if (isPasteCombination(combination)) this.dynamicEntry = true;
      this.addEntry(keyCombinationText(combination));
    } else this.addEntry(text);
  }

  private addEntry(text: string): void {
    if (!text) return;
    this.enteredTexts.add(text);
    if (this.enteredSequence.length < 10_000) this.enteredSequence.push(text);
    else this.dynamicEntry = true;
  }

  private navigationArguments(name: string, args: AnyNode[]): void {
    const first = args[0];
    if (!first) {
      if (NAVIGATION_MEMBERS_WITHOUT_URL.has(name)) return;
      fail(`${name} requires a literal URL`);
    }
    const url = staticString(first);
    if (url === undefined) fail(`${name} must be called with a literal URL`);
    const filePath = fileUrlPath(url);
    if (filePath !== undefined) {
      this.fileUrls.add(filePath);
      if (LOADING_NAVIGATION_MEMBERS.has(name)) {
        this.navigates = true;
        this.navigationUrls.add(url.trim());
      }
      return;
    }
    const origin = browserSiteOriginOf(url);
    if (!origin) fail(`${name} must be called with an absolute http(s) URL`);
    this.urlOrigins.add(origin);
    if (LOADING_NAVIGATION_MEMBERS.has(name)) {
      this.navigates = true;
      this.navigationUrls.add(url.trim());
    }
  }

  private templateLiteral(node: AnyNode, scope: Scope): void {
    const quasis = (node.quasis as AnyNode[]).map((quasi) => {
      const cooked = (quasi.value as { cooked?: string | null }).cooked;
      if (typeof cooked !== "string") fail("Invalid template literal");
      return cooked;
    });
    const expressions = node.expressions as AnyNode[];
    if (expressions.length === 0) {
      this.stringValue(quasis.join(""));
      return;
    }
    if (quasis.join("").includes("://")) {
      fail("A template literal that builds a URL from expressions is not allowed");
    }
    for (const quasi of quasis) {
      if (isUrlLike(quasi)) fail("A template literal that builds a URL is not allowed");
    }
    for (const expression of expressions) this.expression(expression, scope);
  }

  private stringValue(value: string): void {
    if (!isUrlLike(value)) return;
    const filePath = fileUrlPath(value.trim());
    if (filePath !== undefined) {
      this.fileUrls.add(filePath);
      return;
    }
    const origin = browserSiteOriginOf(value.trim());
    if (!origin) fail("The cell contains a URL that is not an absolute http(s) URL");
    this.urlOrigins.add(origin);
  }
}

// -----------------------------------------------
// AST helpers
// -----------------------------------------------

function propertyKeyName(key: AnyNode): string | undefined {
  if (key.type === "Identifier") return String(key.name);
  if (key.type === "Literal" && (typeof key.value === "string" || typeof key.value === "number")) {
    return String(key.value);
  }
  return undefined;
}

function staticString(node: AnyNode): string | undefined {
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && (node.expressions as AnyNode[]).length === 0) {
    const cooked = ((node.quasis as AnyNode[])[0]?.value as { cooked?: string | null })?.cooked;
    return typeof cooked === "string" ? cooked : undefined;
  }
  return undefined;
}

function isStringLiteral(node: AnyNode | undefined, expected?: string): boolean {
  if (!node || node.type !== "Literal" || typeof node.value !== "string") return false;
  return expected === undefined || node.value === expected;
}

function isStaticMemberChain(node: AnyNode, names: string[]): boolean {
  let current: AnyNode = node;
  for (let index = names.length - 1; index > 0; index -= 1) {
    if (current.type !== "MemberExpression" || current.computed || current.optional) return false;
    const property = current.property as AnyNode;
    if (property.type !== "Identifier" || property.name !== names[index]) return false;
    current = current.object as AnyNode;
  }
  return current.type === "Identifier" && current.name === names[0];
}

function singleShorthandPatternName(id: AnyNode): string | undefined {
  if (id.type !== "ObjectPattern") return undefined;
  const properties = id.properties as AnyNode[];
  if (properties.length !== 1) return undefined;
  const property = properties[0]!;
  if (property.type !== "Property" || property.computed || !property.shorthand) return undefined;
  const key = property.key as AnyNode;
  const value = property.value as AnyNode;
  if (key.type !== "Identifier" || value.type !== "Identifier" || key.name !== value.name) {
    return undefined;
  }
  return String(key.name);
}

/** pathToFileURL(join(root, "scripts", "browser-client.mjs")).href */
function isClientUrlExpression(node: AnyNode, rootName: string): boolean {
  if (node.type !== "MemberExpression" || node.computed || node.optional) return false;
  const property = node.property as AnyNode;
  if (property.type !== "Identifier" || property.name !== "href") return false;
  const outer = node.object as AnyNode;
  if (
    outer.type !== "CallExpression" ||
    (outer.callee as AnyNode).type !== "Identifier" ||
    (outer.callee as AnyNode).name !== "pathToFileURL" ||
    (outer.arguments as AnyNode[]).length !== 1
  ) {
    return false;
  }
  const inner = (outer.arguments as AnyNode[])[0]!;
  if (
    inner.type !== "CallExpression" ||
    (inner.callee as AnyNode).type !== "Identifier" ||
    (inner.callee as AnyNode).name !== "join"
  ) {
    return false;
  }
  const parts = inner.arguments as AnyNode[];
  return (
    parts.length === 3 &&
    parts[0]!.type === "Identifier" &&
    parts[0]!.name === rootName &&
    isStringLiteral(parts[1], "scripts") &&
    isStringLiteral(parts[2], "browser-client.mjs")
  );
}
