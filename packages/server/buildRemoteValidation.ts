export interface RemoteServerBundleValidationInput {
  /** Input paths from the esbuild metafile of the bundle. */
  bundledInputs: string[];
  source: string;
}

const unresolvedUndiciRuntimeImportPattern = /\b(?:require|import)\d*\(["']undici["']\)/;
// Microsoft's node-pty package, under any node_modules layout (flat or pnpm's .pnpm store).
const microsoftNodePtyInputPattern = /(?:^|\/)node_modules\/node-pty\//;
// The lydell wrapper that matches the shipped pty.node (`@lydell/node-pty-<platform>/lib/...`).
const lydellNodePtyInputPattern = /(?:^|\/)node_modules\/@lydell\/node-pty-[^/]+\/lib\//;

export function validateRemoteServerBundle({ bundledInputs, source }: RemoteServerBundleValidationInput): void {
  // The remote deploy ships `pty.node` from `@lydell/node-pty-<platform>`, whose resize takes pixel
  // arguments. Microsoft's wrapper calls the 3-argument form, so every terminal resize throws.
  // The metafile inputs decide this, independent of minification.
  const normalizedInputs = bundledInputs.map((input) => input.replaceAll("\\", "/"));
  const microsoftInputs = normalizedInputs.filter((input) => microsoftNodePtyInputPattern.test(input));
  if (microsoftInputs.length > 0) {
    throw new Error(
      `Remote server bundle must not include Microsoft node-pty (${microsoftInputs[0]}); use the @lydell/node-pty wrapper that matches the shipped pty.node.`,
    );
  }
  if (!normalizedInputs.some((input) => lydellNodePtyInputPattern.test(input))) {
    throw new Error("Remote server bundle must include the @lydell/node-pty wrapper that matches the shipped pty.node.");
  }

  const hasUnresolvedUndiciRuntimeImport = unresolvedUndiciRuntimeImportPattern.test(source);
  if (hasUnresolvedUndiciRuntimeImport) {
    // Remote deploy uploads only the single orvlet-server.cjs to ~/.orvlet/server/, with no
    // node_modules, so a bare undici import would fail at runtime.
    throw new Error(
      'Remote server bundle must inline undici. Found unresolved runtime dependency "undici".',
    );
  }
}
