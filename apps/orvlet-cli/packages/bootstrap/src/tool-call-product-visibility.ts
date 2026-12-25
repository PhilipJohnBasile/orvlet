const EMPTY_TOOL_NAME_PLACEHOLDER = "empty_tool_name";

/**
 * Recovering empty tools only serves model continuation; it should not be materialized as a user-visible tool line.
 * The fixed position of the string may also be registry / MCP / alias; a legal tool name cannot by itself serve as a hidden basis.
 * live identifies only the original empty name; cold/legacy also requires the name and persistence metadata to exist at the same time.
 */
export function shouldHideInvalidToolCallFromProduct(
  toolName: unknown,
  metadata?: Record<string, unknown>,
): boolean {
  if (typeof toolName !== "string") return false;
  if (toolName.trim().length === 0) return true;

  const providerToolName = metadata?.providerToolName;
  return (
    toolName === EMPTY_TOOL_NAME_PLACEHOLDER &&
    providerToolName !== undefined &&
    typeof providerToolName === "string" &&
    providerToolName.trim().length === 0
  );
}
