/**
 * The saved MCP preset the agent asked to add (`app_install_mcp_preset`, specs/mcp-presets.md "Adding a
 * preset from chat"). Settings → MCP consumes it once and opens the prefilled new-server form; the
 * user confirms there and enters any secret, which never passes through the model.
 */
let pendingPresetId: string | undefined;
const listeners = new Set<() => void>();

export function setPendingMcpPreset(presetId: string): void {
  pendingPresetId = presetId;
  for (const listener of listeners) listener();
}

export function consumePendingMcpPreset(): string | undefined {
  const value = pendingPresetId;
  pendingPresetId = undefined;
  return value;
}

export function addPendingMcpPresetListener(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
