// Server diagnostics as lint markers with "Quick fix…" and "Fix with agent" (specs/file-editor.md,
// "Language intelligence"). Replaces the package's own `serverDiagnostics` so each marker keeps the
// server's diagnostic for code-action requests and can offer the editor's actions.
import { LSPPlugin, type LSPClient, type LSPClientExtension } from "@codemirror/lsp-client";
import { forEachDiagnostic, setDiagnostics, type Action, type Diagnostic } from "@codemirror/lint";
import type { EditorState } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import { languageFeatureDeps, type DiagnosticFixRequest } from "./languageFeatureDeps.js";
import { sameFileUri, type LspRange } from "./workspaceEdit.js";

export interface LspDiagnostic {
  range: LspRange;
  severity?: number;
  code?: number | string;
  source?: string;
  message: string;
}

/** The server's diagnostic behind each lint marker (kept by object identity through edits). */
const serverDiagnostic = new WeakMap<Diagnostic, LspDiagnostic>();
/** How many times the server published diagnostics for each editor (Tab to import waits for one). */
const publishCount = new WeakMap<EditorView, number>();

export function diagnosticsPublishCount(view: EditorView): number {
  return publishCount.get(view) ?? 0;
}

const SEVERITIES = ["error", "warning", "info", "hint"] as const;
function toSeverity(value: number | undefined): Diagnostic["severity"] {
  return value === 2 ? "warning" : value === 3 ? "info" : value === 4 ? "hint" : "error";
}

/** LSP diagnostics whose current range touches [from, to]. */
export function serverDiagnosticsAt(state: EditorState, from: number, to: number): LspDiagnostic[] {
  const found: LspDiagnostic[] = [];
  forEachDiagnostic(state, (diagnostic, start, end) => {
    const original = serverDiagnostic.get(diagnostic);
    if (original && start <= to && end >= from) found.push(original);
  });
  return found;
}

/** Counts of active diagnostics in an editor state, for the status bar. */
export interface DiagnosticSummary {
  errors: number;
  warnings: number;
  info: number;
  hints: number;
  total: number;
}

export const EMPTY_DIAGNOSTIC_SUMMARY: DiagnosticSummary = { errors: 0, warnings: 0, info: 0, hints: 0, total: 0 };

export function summarizeDiagnostics(state: EditorState): DiagnosticSummary {
  let errors = 0;
  let warnings = 0;
  let info = 0;
  let hints = 0;
  forEachDiagnostic(state, (diagnostic) => {
    if (diagnostic.severity === "error") errors += 1;
    else if (diagnostic.severity === "warning") warnings += 1;
    else if (diagnostic.severity === "info") info += 1;
    else hints += 1;
  });
  const total = errors + warnings + info + hints;
  return total === 0 ? EMPTY_DIAGNOSTIC_SUMMARY : { errors, warnings, info, hints, total };
}

/** Error diagnostics after `position`, as document positions (for the jump hint). */
export function nextErrorAfter(state: EditorState, position: number): number | null {
  let best: number | null = null;
  forEachDiagnostic(state, (diagnostic, start) => {
    if (diagnostic.severity === "error" && start > position && (best === null || start < best)) best = start;
  });
  return best;
}

function isLspDiagnostic(value: unknown): value is LspDiagnostic {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  const range = record.range as Record<string, Record<string, unknown>> | undefined;
  return (
    typeof record.message === "string" &&
    typeof range === "object" &&
    range !== null &&
    Number.isInteger(range.start?.line) &&
    Number.isInteger(range.start?.character) &&
    Number.isInteger(range.end?.line) &&
    Number.isInteger(range.end?.character)
  );
}

export function buildFixRequest(view: EditorView, diagnostic: LspDiagnostic, from: number): DiagnosticFixRequest | null {
  const deps = view.state.facet(languageFeatureDeps);
  if (!deps) return null;
  const line = view.state.doc.lineAt(Math.min(from, view.state.doc.length));
  const first = Math.max(1, line.number - 10);
  const last = Math.min(view.state.doc.lines, line.number + 9);
  const excerpt: string[] = [];
  for (let number = first; number <= last; number += 1) excerpt.push(`${number}: ${view.state.doc.line(number).text}`);
  return {
    path: deps.filePath,
    line: line.number,
    column: from - line.from + 1,
    severity: SEVERITIES[(diagnostic.severity ?? 1) - 1] ?? "error",
    ...(diagnostic.source ? { source: diagnostic.source } : {}),
    ...(diagnostic.code !== undefined ? { code: String(diagnostic.code) } : {}),
    message: diagnostic.message,
    excerpt: excerpt.join("\n"),
  };
}

/** The text sent to the task for "Fix with agent". */
export function formatFixRequest(request: DiagnosticFixRequest, workspacePath: string): string {
  const path = request.path.startsWith(`${workspacePath}/`) ? request.path.slice(workspacePath.length + 1) : request.path;
  const origin = [request.source, request.code].filter(Boolean).join(" ");
  return [
    `Fix this problem in ${path}:${request.line}:${request.column}.`,
    "",
    `${request.severity}${origin ? ` [${origin}]` : ""}: ${request.message}`,
    "",
    "```",
    request.excerpt,
    "```",
  ].join("\n");
}

export interface DiagnosticActions {
  quickFix(view: EditorView, from: number, to: number): void;
}

function actionsFor(view: EditorView, diagnostic: LspDiagnostic, handlers: DiagnosticActions): Action[] {
  const deps = view.state.facet(languageFeatureDeps);
  const actions: Action[] = [{ name: "Quick fix…", apply: (target, from, to) => handlers.quickFix(target, from, to) }];
  actions.push({
    name: "Fix with agent",
    ...(deps?.fixWithAgent ? {} : { markClass: "cm-lsp-action-disabled" }),
    apply: (target, from) => {
      const current = target.state.facet(languageFeatureDeps);
      if (!current?.fixWithAgent) {
        current?.report("Open a task in this workspace to ask the agent.", "error");
        return;
      }
      const request = buildFixRequest(target, diagnostic, from);
      if (!request) return;
      void current.fixWithAgent(request).then((sent) =>
        current.report(sent ? "Asked the agent to fix the problem." : "The task did not accept the request.", sent ? "info" : "error"),
      );
    },
  });
  return actions;
}

function publish(client: LSPClient, params: unknown, handlers: DiagnosticActions): boolean {
  if (typeof params !== "object" || params === null) return false;
  const { uri, version, diagnostics } = params as { uri?: unknown; version?: unknown; diagnostics?: unknown };
  if (typeof uri !== "string" || !Array.isArray(diagnostics)) return false;
  const file = client.workspace.files.find((entry) => sameFileUri(entry.uri, uri));
  if (!file || (typeof version === "number" && version !== file.version)) return false;
  const view = file.getView();
  const plugin = view ? LSPPlugin.get(view) : null;
  if (!view || !plugin) return false;
  const doc = plugin.syncedDoc;
  const items: Diagnostic[] = [];
  for (const raw of diagnostics.slice(0, 500)) {
    if (!isLspDiagnostic(raw)) continue;
    try {
      const from = plugin.unsyncedChanges.mapPos(plugin.fromPosition(raw.range.start, doc));
      const to = plugin.unsyncedChanges.mapPos(plugin.fromPosition(raw.range.end, doc));
      const item: Diagnostic = {
        from: Math.min(from, to),
        to: Math.max(from, to),
        severity: toSeverity(raw.severity),
        message: raw.message,
        ...(raw.source ? { source: raw.source } : {}),
        actions: actionsFor(view, raw, handlers),
      };
      serverDiagnostic.set(item, raw);
      items.push(item);
    } catch {
      // A position beyond the synced document; the next publish replaces it.
    }
  }
  view.dispatch(setDiagnostics(view.state, items));
  publishCount.set(view, diagnosticsPublishCount(view) + 1);
  return true;
}

/** Sends typing to the server half a second after it stops (the package's own sync is internal). */
const syncAfterTyping = ViewPlugin.fromClass(
  class {
    private timer: ReturnType<typeof setTimeout> | null = null;
    update(update: ViewUpdate) {
      if (!update.docChanged) return;
      if (this.timer !== null) clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        this.timer = null;
        LSPPlugin.get(update.view)?.client.sync();
      }, 500);
    }
    destroy() {
      if (this.timer !== null) clearTimeout(this.timer);
    }
  },
);

export function serverDiagnosticsWithActions(handlers: DiagnosticActions): LSPClientExtension {
  return {
    clientCapabilities: {
      textDocument: {
        publishDiagnostics: { versionSupport: true, relatedInformation: false },
        codeAction: {
          dynamicRegistration: false,
          isPreferredSupport: true,
          codeActionLiteralSupport: {
            codeActionKind: { valueSet: ["", "quickfix", "refactor", "refactor.extract", "refactor.inline", "refactor.rewrite", "source", "source.organizeImports", "source.fixAll"] },
          },
          resolveSupport: { properties: ["edit"] },
        },
        rename: { dynamicRegistration: false, prepareSupport: false },
        references: { dynamicRegistration: false },
        definition: { dynamicRegistration: false, linkSupport: true },
        documentSymbol: { dynamicRegistration: false, hierarchicalDocumentSymbolSupport: true },
      },
      workspace: { workspaceEdit: { documentChanges: true } },
    },
    notificationHandlers: {
      "textDocument/publishDiagnostics": (client, params) => publish(client, params, handlers),
    },
    editorExtension: syncAfterTyping,
  };
}
