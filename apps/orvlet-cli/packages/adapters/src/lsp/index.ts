// Language server support for agent tools (specs/lsp.md).

export { LspServerPool, disposeLspServerPool, workspaceKeyOf } from "./pool.js";
export type { LspLeaseOptions, LspServerPoolOptions } from "./pool.js";
export type { LspToolLease } from "./lease.js";
export type { LspPluginSource, LspServerSpec } from "./config.js";
export { BUILTIN_LSP_SERVERS, ExecutableLocator } from "./builtin-servers.js";
