/**
 * "Next turn only" choice of the composer's AI picker (row 3226, specs/multi-ai-chat.md "AI picker").
 * Renderer memory only: a model picked while "Next turn only" is on answers the task's next message and the task keeps
 * its own model; the send consumes the choice. The command carries `modelExecution.selectionScope = "execution"`, so
 * the runtime never writes the model into the task's configuration.
 */
import { create } from "zustand";

export interface NextTurnModelChoice {
  providerId: string;
  modelId: string;
  label: string;
  /** The reasoning level the model needs, when it declares levels. */
  reasoningLevel?: string;
}

export interface NextTurnAgentChoice {
  id: string;
  title: string;
}

interface NextTurnAiState {
  /** Whether the picker's next model choice is for one turn only. */
  armed: boolean;
  /** The pending one-turn model of each task. */
  bySessionId: Record<string, NextTurnModelChoice>;
  /** The pending one-turn agent of each task (an external agent that carries out only the next message). */
  agentBySessionId: Record<string, NextTurnAgentChoice>;
  /** After a one-turn agent turn: the agent to switch back to once the turn settles (null = Orvlet). */
  returnToBySessionId: Record<string, string | null>;
  setArmed: (armed: boolean) => void;
  chooseAgent: (sessionId: string, choice: NextTurnAgentChoice) => void;
  setReturnTo: (sessionId: string, agentId: string | null) => void;
  clearReturnTo: (sessionId: string) => void;
  choose: (sessionId: string, choice: NextTurnModelChoice) => void;
  clear: (sessionId: string) => void;
}

export const useNextTurnAiStore = create<NextTurnAiState>((set) => ({
  armed: false,
  bySessionId: {},
  agentBySessionId: {},
  returnToBySessionId: {},
  chooseAgent: (sessionId, choice) =>
    set((state) => ({ armed: false, agentBySessionId: { ...state.agentBySessionId, [sessionId]: choice } })),
  setReturnTo: (sessionId, agentId) =>
    set((state) => ({ returnToBySessionId: { ...state.returnToBySessionId, [sessionId]: agentId } })),
  clearReturnTo: (sessionId) =>
    set((state) => {
      if (!(sessionId in state.returnToBySessionId)) return state;
      const returnToBySessionId = { ...state.returnToBySessionId };
      delete returnToBySessionId[sessionId];
      return { returnToBySessionId };
    }),
  setArmed: (armed) => set((state) => (state.armed === armed ? state : { armed })),
  choose: (sessionId, choice) =>
    set((state) => ({ armed: false, bySessionId: { ...state.bySessionId, [sessionId]: choice } })),
  clear: (sessionId) =>
    set((state) => {
      if (!state.bySessionId[sessionId] && !state.agentBySessionId[sessionId]) return state;
      const bySessionId = { ...state.bySessionId };
      const agentBySessionId = { ...state.agentBySessionId };
      delete bySessionId[sessionId];
      delete agentBySessionId[sessionId];
      return { bySessionId, agentBySessionId };
    }),
}));

/** The submission fields of a one-turn model: the model itself and the execution-only scope. */
export function nextTurnSubmissionFields(choice: NextTurnModelChoice | undefined): {
  modelSelection: { providerId: string; modelId: string; options?: { reasoningLevel: string } };
  modelExecution: { selectionScope: "execution" };
} | null {
  if (!choice) return null;
  return {
    modelSelection: {
      providerId: choice.providerId,
      modelId: choice.modelId,
      ...(choice.reasoningLevel ? { options: { reasoningLevel: choice.reasoningLevel } } : {}),
    },
    modelExecution: { selectionScope: "execution" },
  };
}
