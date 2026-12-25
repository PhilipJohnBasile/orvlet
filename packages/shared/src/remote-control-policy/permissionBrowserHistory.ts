import type { PermissionPresentation } from "./permissionPresentationTypes.js";

/**
 * "Let Orvlet search your built-in browser history?" for BrowserMemorySearch (specs/browser-memory.md,
 * "The agent"; row 1804): the agent asks for access to the pages visited in the built-in browser, and
 * nothing is read until the user approves. Undefined for any other tool.
 */
export function describeBrowserHistoryRequest(toolName: string, input: unknown): PermissionPresentation | undefined {
  if (toolName !== "BrowserMemorySearch") return undefined;
  const record = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : null;
  const query = typeof record?.query === "string" ? record.query.trim() : "";
  const site = typeof record?.site === "string" ? record.site.trim() : "";
  return {
    category: "other",
    action: { id: "permission.action.browserHistorySearch" },
    title: { id: "permission.title.browserHistorySearch" },
    risk: { id: "permission.risk.browserHistorySearch" },
    targets: [
      ...(query ? [{ kind: "query" as const, label: { id: "permission.target.query" }, value: query.slice(0, 200) }] : []),
      ...(site ? [{ kind: "host" as const, label: { id: "permission.target.site" }, value: site.slice(0, 200) }] : []),
    ],
  };
}
