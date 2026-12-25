import type { ExecutionShellSelection } from "@orvlet/contracts";

// provider-visible embedded branch It is defaultly opened; the executive level is only clearly supported POSIX
// shell function of session shell Injected in find()/grep() alias.
const ENABLE_EMBEDDED_SEARCH_BASH_PRELUDE = true;

export function shouldInjectEmbeddedSearchBashPrelude(): boolean {
  return ENABLE_EMBEDDED_SEARCH_BASH_PRELUDE;
}

export function supportsEmbeddedSearchShellSelection(
  selection: ExecutionShellSelection | undefined,
): boolean {
  return selection?.dialect === "posix";
}
