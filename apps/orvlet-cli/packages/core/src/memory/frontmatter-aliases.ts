import { isAlias, visit, type Document } from "yaml";

/** Whether a parsed memory frontmatter uses a YAML alias anywhere (specs/agent-memory.md "Provenance"). */
export function frontmatterHasAliases(document: Document): boolean {
  let found = false;
  visit(document, {
    Alias() {
      found = true;
      return visit.BREAK;
    },
  });
  return found || (document.contents !== null && isAlias(document.contents));
}
