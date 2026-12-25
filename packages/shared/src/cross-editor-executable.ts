/**
 * Cross-editor executable translation planning (specs/cross-editor-executable-translation.md,
 * row 1611). Pure: it classifies the executable pieces a row 1610 inspector reported and names
 * the Orvlet owner or class that handles each one. It executes, converts, resolves, fetches and
 * writes nothing; running foreign code stays disabled with no setting that turns it on.
 */
import type { CrossEditorExtensionReport } from "./cross-editor-manifest.js";

/**
 * Translation never converts or runs foreign-editor code (specs/cross-editor-executable-
 * translation.md, "Decision"): imports bridge to existing owners or generate Orvlet-format
 * skeletons (`cross-editor-skeleton.ts`). Running VS Code extension code is class 2, a separate
 * path through the Local Host's OS-sandboxed runner (`foreign-extension-sandbox.ts`), never this.
 */
export const CROSS_EDITOR_EXECUTABLE_TRANSLATION_ENABLED = false;

/**
 * Guards every translation entry point that would run or convert foreign executable code. Always
 * throws: translation never does, so no import can drift into running foreign code. Class 2
 * (sandboxed VS Code extension commands) is not translation and has its own gate,
 * `assertSandboxedForeignExecutionAvailable`.
 */
export function assertExecutableTranslationEnabled(): never {
  throw new Error(
    "Translating or running foreign-editor extension code from an import is disabled " +
      "(specs/cross-editor-executable-translation.md, owner security decision). Declarative " +
      "translation, owner bridges and generated Orvlet extension skeletons are unaffected; VS Code " +
      "extension packages run only through the separate OS-sandboxed runner.",
  );
}

export type ExecutableDisposition =
  | "bridge-existing-owner"
  | "generate-orvlet-skeleton"
  | "blocked-owner-decision"
  | "not-executable";

export type ExecutableApproval =
  | "install"
  | "enable-extension"
  | "network"
  | "tool-calls"
  | "owner-security-decision";

export interface ExecutableMatrixRow {
  disposition: ExecutableDisposition;
  /** The existing Orvlet owner a future slice would use, when one exists. */
  owner?: string;
  requiredApprovals: readonly ExecutableApproval[];
  detail: string;
}

const OWNER_DECISION = "owner-security-decision" as const;

/**
 * One row per executable piece kind the row 1610 inspectors can report. Kinds absent here are
 * declarative pieces the row 1610 translators own (`not-executable`) when the inspector gave
 * them a non-`unsupported` status; an unrecognized `unsupported` kind fails closed (see
 * `planExecutableTranslation`).
 */
export const CROSS_EDITOR_EXECUTABLE_MATRIX: Readonly<Record<string, ExecutableMatrixRow>> = {
  main: {
    disposition: "blocked-owner-decision",
    requiredApprovals: [OWNER_DECISION, "install", "enable-extension", "tool-calls"],
    detail:
      "Foreign extension code. An import never runs it: Orvlet has no VS Code/Nova extension host " +
      "and the Orvlet extension context (specs/extensions.md) is not a security boundary. A VS Code " +
      "extension's own package (.vsix or Open VSX) can instead be installed, license-accepted, " +
      "enabled and run command by command in Orvlet's macOS OS sandbox (Settings → Extensions → " +
      "VS Code extensions (sandboxed)); Nova scripts stay blocked.",
  },
  pluginCode: {
    disposition: "blocked-owner-decision",
    requiredApprovals: [OWNER_DECISION, "install", "enable-extension", "tool-calls"],
    detail:
      "JetBrains JVM plugin code for the IntelliJ Platform. Orvlet has no JetBrains plugin " +
      "runtime and no approved boundary for running it.",
  },
  activationEvents: {
    disposition: "blocked-owner-decision",
    requiredApprovals: [OWNER_DECISION],
    detail:
      "Activation events only matter to extension code; without an approved way to run that code they translate to nothing.",
  },
  commands: {
    disposition: "generate-orvlet-skeleton",
    owner: "Orvlet extensions (specs/extensions.md)",
    requiredApprovals: ["enable-extension"],
    detail:
      "Class 1: Orvlet can generate a NEW Orvlet-format extension file that registers one slash " +
      "command per declared command, each failing with \"Not implemented\" until you write it. " +
      "No foreign handler is copied, converted or run; the file is shown for review, saved only " +
      "where you choose, and runs only under the Orvlet extension rules (a project extension " +
      "stays off until you enable it, pinned to its hash).",
  },
  actions: {
    disposition: "generate-orvlet-skeleton",
    owner: "Orvlet extensions (specs/extensions.md)",
    requiredApprovals: ["enable-extension"],
    detail:
      "Class 1: declared JetBrains actions can become a NEW Orvlet extension skeleton with one " +
      "unimplemented slash command per action id. The plugin's JVM code is never read or run.",
  },
  extensions: {
    disposition: "blocked-owner-decision",
    requiredApprovals: [OWNER_DECISION],
    detail:
      "Declared JetBrains platform extensions are IntelliJ Platform extension points with no " +
      "Orvlet owner. No class covering them is approved, so nothing is generated or run.",
  },
  debuggers: {
    disposition: "blocked-owner-decision",
    requiredApprovals: [OWNER_DECISION, "install", "tool-calls"],
    detail:
      "Debug adapters are separate executable programs. Running one needs the same install and tool approvals as any Orvlet extension, plus an approved boundary.",
  },
  taskDefinitions: {
    disposition: "blocked-owner-decision",
    requiredApprovals: [OWNER_DECISION, "tool-calls"],
    detail:
      "Task providers are extension-host code; they stand or fall with the decision for `main`.",
  },
  terminal: {
    disposition: "blocked-owner-decision",
    requiredApprovals: [OWNER_DECISION, "tool-calls"],
    detail:
      "Extension terminal profiles would launch extension-chosen programs, which needs explicit tool approval under an approved boundary.",
  },
  mcpServerDefinitionProviders: {
    disposition: "bridge-existing-owner",
    owner: "MCP servers (specs/plugin-sources.md, specs/mcp-bundles.md)",
    requiredApprovals: ["install", "network", "tool-calls"],
    detail:
      "No foreign code runs for translation. An MCP server the package declares is configured " +
      "by the user through the existing MCP Registry draft or .mcpb review, with the usual MCP " +
      "approvals; the translator configures nothing by itself.",
  },
};

export interface ExecutablePlanEntry {
  kind: string;
  disposition: ExecutableDisposition;
  owner?: string;
  requiredApprovals: readonly ExecutableApproval[];
  detail: string;
}

export interface ExecutableTranslationPlan {
  identity: CrossEditorExtensionReport["identity"];
  entries: ExecutablePlanEntry[];
  /** True when any entry is blocked on the owner security decision. */
  needsOwnerDecision: boolean;
  error?: string;
}

/**
 * Plans executable translation for one inspected package: one entry per inspected piece, in
 * report order, nothing dropped. Declarative pieces (anything the inspector did not mark
 * `unsupported`) pass through as `not-executable`; known executable kinds take their matrix row;
 * an unrecognized `unsupported` kind fails closed to `blocked-owner-decision` so a future
 * inspector kind can never default to something runnable.
 */
export function planExecutableTranslation(
  report: CrossEditorExtensionReport,
): ExecutableTranslationPlan {
  if (report.error) {
    return {
      identity: report.identity,
      entries: [],
      needsOwnerDecision: false,
      error: report.error,
    };
  }
  const entries: ExecutablePlanEntry[] = report.pieces.map((piece) => {
    const row = CROSS_EDITOR_EXECUTABLE_MATRIX[piece.kind];
    if (row) {
      return {
        kind: piece.kind,
        disposition: row.disposition,
        ...(row.owner ? { owner: row.owner } : {}),
        requiredApprovals: row.requiredApprovals,
        detail: row.detail,
      };
    }
    if (piece.status !== "unsupported") {
      return {
        kind: piece.kind,
        disposition: "not-executable",
        requiredApprovals: [],
        detail: "Declarative piece; row 1610 translation or reporting owns it. No code runs.",
      };
    }
    return {
      kind: piece.kind,
      disposition: "blocked-owner-decision",
      requiredApprovals: [OWNER_DECISION],
      detail:
        "An unsupported piece kind with no entry in the executable capability matrix. It is " +
        "treated as blocked (fail closed), never as translatable or runnable.",
    };
  });
  return {
    identity: report.identity,
    entries,
    needsOwnerDecision: entries.some(
      (entry) =>
        entry.disposition === "blocked-owner-decision" ||
        entry.requiredApprovals.includes(OWNER_DECISION),
    ),
  };
}
