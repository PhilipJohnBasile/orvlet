// Per-turn tool withholding chosen in the composer (row 2519, specs/turn-tool-withholding.md):
// the names apply to the next message only and are cleared when that message is sent, so the next
// turn offers the tools again. The inspector lists what the turn actually withheld.
import { create } from "zustand";

interface TurnToolWithholdingState {
  byWorkspaceKey: Record<string, readonly string[]>;
  set: (workspaceKey: string, tools: readonly string[]) => void;
  clear: (workspaceKey: string) => void;
}

export const useTurnToolWithholdingStore = create<TurnToolWithholdingState>()((set) => ({
  byWorkspaceKey: {},
  set: (workspaceKey, tools) => {
    const unique = [...new Set(tools.map((tool) => tool.trim()).filter(Boolean))];
    set((state) => {
      const byWorkspaceKey = { ...state.byWorkspaceKey };
      if (unique.length === 0) delete byWorkspaceKey[workspaceKey];
      else byWorkspaceKey[workspaceKey] = unique;
      return { byWorkspaceKey };
    });
  },
  clear: (workspaceKey) => set((state) => {
    if (!(workspaceKey in state.byWorkspaceKey)) return state;
    const byWorkspaceKey = { ...state.byWorkspaceKey };
    delete byWorkspaceKey[workspaceKey];
    return { byWorkspaceKey };
  }),
}));

/** The tools withheld for this workspace's next message; empty when none were chosen. */
export function readTurnToolWithholding(workspaceKey: string): readonly string[] {
  return useTurnToolWithholdingStore.getState().byWorkspaceKey[workspaceKey] ?? [];
}

/** Consumes the list for one send: the next message carries it, later turns do not. */
export function takeTurnToolWithholding(workspaceKey: string): readonly string[] {
  const tools = readTurnToolWithholding(workspaceKey);
  if (tools.length > 0) useTurnToolWithholdingStore.getState().clear(workspaceKey);
  return tools;
}

export function setTurnToolWithholding(workspaceKey: string, tools: readonly string[]): void {
  useTurnToolWithholdingStore.getState().set(workspaceKey, tools);
}

export function clearTurnToolWithholding(workspaceKey: string): void {
  useTurnToolWithholdingStore.getState().clear(workspaceKey);
}

const TOOL_NAME = /^(?:\*|[A-Za-z0-9_.:-]{1,200})$/u;

/**
 * `/withhold Read, Grep` — the exact tool names to withhold from the next message;
 * `/withhold clear` removes them. Returns null when the text is not this command; an invalid entry
 * makes the command invalid (the composer keeps the text so the user can fix it).
 */
export function parseWithholdCommand(text: string): { tools: readonly string[] } | { error: string } | null {
  const match = /^\/withhold(?:\s+([\s\S]*))?$/iu.exec(text.trim());
  if (!match) return null;
  const args = (match[1] ?? "").trim();
  if (!args || /^clear$/iu.test(args)) return { tools: [] };
  const tools = args.split(/[\s,]+/u).map((tool) => tool.trim()).filter(Boolean);
  const invalid = tools.find((tool) => !TOOL_NAME.test(tool));
  if (invalid) {
    return {
      error: `"${invalid.slice(0, 60)}" is not a tool name. Use exact names from the tool list, separated by commas.`,
    };
  }
  return { tools };
}
