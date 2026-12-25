/**
 * Service contract of sandboxed VS Code extension commands (row 1611 class 2,
 * specs/cross-editor-executable-translation.md, "Class 2"): the Local Host operations behind
 * Settings → Extensions → VS Code extensions (sandboxed) and the data they exchange with the UI.
 */
import type { ForeignExtensionCommand, ForeignExtensionManifestAnalysis, ForeignSelection } from "./foreign-extension-sandbox.js";
import type { OpenVsxThemeSearchResult } from "./open-vsx.js";

// ── Service contract (Local Host ↔ UI) ─────────────────────────────────────────────────────

export type ForeignExtensionSource =
  | { kind: "open-vsx"; namespace: string; name: string }
  | { kind: "file"; fileName: string };

export interface ForeignExtensionLicense {
  /** The license the registry or manifest declares, verbatim. */
  declared?: string;
  /** The package's own license file name and text, verbatim (bounded). */
  fileName?: string;
  text?: string;
}

/** A package parsed in memory for review; nothing is written until Install. */
export interface ForeignExtensionReview {
  stagingId: string;
  source: ForeignExtensionSource;
  packageSha256: string;
  /** True when the registry's published `.sha256` matched the downloaded bytes. */
  registrySha256Verified: boolean;
  registry?: { verified: boolean; deprecated: boolean; license?: string; repository?: string };
  analysis: ForeignExtensionManifestAnalysis;
  license: ForeignExtensionLicense;
  /** The exact license statement the user accepts; Install must echo it unchanged. */
  consentText: string;
  fileCount: number;
  unpackedBytes: number;
  /** Version already installed under the same id, if any (Install replaces it, off). */
  installedVersion?: string;
}

export interface ForeignExtensionView {
  id: string;
  version: string;
  displayName?: string;
  description?: string;
  source: ForeignExtensionSource;
  packageSha256: string;
  treeSha256: string;
  license: ForeignExtensionLicense;
  licenseAcceptedAt: number;
  installedAt: number;
  enabled: boolean;
  commands: ForeignExtensionCommand[];
  notUsed: string[];
  enginesVscode?: string;
  packageDir: string;
  storageDir: string;
}

export interface ForeignExtensionList {
  extensions: ForeignExtensionView[];
  /** Why runs are impossible on this system (not macOS, no sandbox-exec); absent when available. */
  unavailableReason?: string;
}

export interface ForeignExtensionRunRequest {
  id: string;
  command: string;
  workspacePath: string;
  workspaceIdentity?: string;
  /** Path of the document relative to the workspace folder. */
  relativePath: string;
  /** Defaults to the whole document selected. */
  selections?: ForeignSelection[];
}

export interface ForeignExtensionRunResult {
  runId: string;
  ok: boolean;
  error?: string;
  extensionId: string;
  command: string;
  relativePath: string;
  originalSha256: string;
  /** The document after the extension's edits, as the Local Host applied them. */
  resultText?: string;
  changed: boolean;
  editCount: number;
  messages: { level: "info" | "warning" | "error"; text: string }[];
  output: { channel: string; text: string }[];
  statusBar: { id: number; text: string; tooltip?: string; visible: boolean }[];
  unsupported: { name: string; detail: string }[];
  console: { level: string; text: string }[];
  registeredCommands: string[];
  durationMs: number;
  sandbox: { profileSha256: string; nodePermissionFlags: string[]; runtime: string };
}

export interface ForeignExtensionWriteRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  relativePath: string;
  expectedOriginalSha256: string;
  text: string;
}

/** The Local Host operations behind Settings → Extensions → VS Code extensions (sandboxed). */
export interface ForeignExtensionOperations {
  listForeignExtensions(): Promise<ForeignExtensionList>;
  searchOpenVsxExtensions(request: { query: string; offset?: number }): Promise<OpenVsxThemeSearchResult>;
  reviewOpenVsxExtension(request: { namespace: string; name: string }): Promise<ForeignExtensionReview>;
  reviewForeignExtensionFile(request: { path: string }): Promise<ForeignExtensionReview>;
  installForeignExtension(request: { stagingId: string; acceptedConsentText: string }): Promise<ForeignExtensionView>;
  setForeignExtensionEnabled(request: { id: string; enabled: boolean; treeSha256?: string }): Promise<ForeignExtensionView>;
  removeForeignExtension(request: { id: string }): Promise<void>;
  runForeignExtensionCommand(request: ForeignExtensionRunRequest): Promise<ForeignExtensionRunResult>;
  writeForeignExtensionResult(request: ForeignExtensionWriteRequest): Promise<{ written: true; sha256: string }>;
}

/** The license statement shown and accepted before install. */
export function foreignExtensionConsentText(input: { id: string; version: string; license: ForeignExtensionLicense }): string {
  const declared = input.license.declared ? `Declared license: ${input.license.declared}` : "Declared license: none stated";
  const file = input.license.text
    ? `License file (${input.license.fileName ?? "LICENSE"}):\n${input.license.text}`
    : "License file: none in the package";
  return `${input.id} ${input.version}\n${declared}\n${file}`;
}
