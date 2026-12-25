// Built-in language server table (detection only; nothing is ever installed) and PATH lookup.
// Both live in `@orvlet/shared` so the Local Host's editor pool uses the same table (specs/lsp.md).
export {
  BUILTIN_LSP_SERVERS,
  builtinInstallHint,
  type BuiltinLspServer,
} from "@orvlet/shared/language-servers";
export { ExecutableLocator } from "@orvlet/shared/language-servers-node";
