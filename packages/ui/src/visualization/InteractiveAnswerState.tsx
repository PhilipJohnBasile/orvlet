import { createContext, useCallback, useContext, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { answerCardStateTarget, readAnswerCardState, writeAnswerCardState } from "./answerCardStateStorage.js";
import type { DiagramInteraction } from "./interactiveAnswerDiagramModel.js";
import type { SceneInteraction } from "./interactiveAnswerSceneModel.js";
import type { BoardInteraction } from "./interactiveAnswerBoardModel.js";
import type { FlashcardsState } from "./interactiveAnswerFlashcardsModel.js";
import type { LessonState } from "./interactiveAnswerLessonModel.js";
import type { PlacesState } from "./interactiveAnswerPlacesModel.js";
import type { ProductsState } from "./interactiveAnswerProductsModel.js";

export interface AnswerInteractionState {
  drafts?: Record<string, string>;
  sort?: { column: number; descending: boolean } | null;
  selected?: number | null;
  /** Form field and what-if input values; re-validated against the record on every read. */
  values?: Record<string, string | number | boolean>;
  /** Checklist checks by item ID. */
  checked?: Record<string, boolean>;
  /** The what-if row being inspected; clamped to the derived run on every read. */
  step?: number;
  /** Selected diagram part, illustrated stage and local separation. */
  diagram?: DiagramInteraction;
  /** Scene preview target and chosen swatch per region. */
  scene?: SceneInteraction;
  /** Image board filter choices. */
  board?: BoardInteraction;
  /** Bill split guests, items, tax and tip; re-validated against the record on every read. */
  split?: unknown;
  /** Flashcard practice position and results; re-validated against the record on every read. */
  flashcards?: FlashcardsState;
  /** Guided lesson progress; re-validated against the record on every read. */
  lesson?: LessonState;
  /** Places map filter and selection; re-validated against the record on every read. */
  places?: PlacesState;
  /** Shopping research shortlist and comparison choices. */
  products?: ProductsState;
  /** Composable tool values, number drafts and timers (specs/answer-tools.md); re-validated on read. */
  tool?: unknown;
}

const EMPTY_STATE: AnswerInteractionState = Object.freeze({});

/** Reads and writes one key's state in the local per-row record (restart restoration). */
export interface AnswerInteractionPersistence {
  load(key: string): AnswerInteractionState | undefined;
  save(key: string, state: AnswerInteractionState): void;
}

/** The window-storage record keyed by workspace identity, session and row (answerCardStateStorage.ts). */
export const localAnswerInteractionPersistence: AnswerInteractionPersistence = {
  load(key) {
    const target = answerCardStateTarget(key);
    return target ? (readAnswerCardState(target.address, target.componentKey) as AnswerInteractionState | undefined) : undefined;
  },
  save(key, state) {
    const target = answerCardStateTarget(key);
    if (target) writeAnswerCardState(target.address, target.componentKey, state);
  },
};

/**
 * The owner of controls that move between live and virtualized history rows. With persistence, a
 * key's first read restores its saved state and every change is saved; reads stay re-validated.
 */
export function createAnswerInteractionStore(capacity = 256, persistence?: AnswerInteractionPersistence) {
  const entries = new Map<string, AnswerInteractionState>();
  const restored = new Set<string>();
  const listeners = new Set<() => void>();
  const trim = () => {
    while (entries.size > Math.max(1, capacity)) entries.delete(entries.keys().next().value!);
  };
  return {
    get(key: string) {
      const live = entries.get(key);
      if (live) return live;
      if (!persistence || restored.has(key)) return EMPTY_STATE;
      restored.add(key);
      const saved = persistence.load(key);
      if (!saved) return EMPTY_STATE;
      entries.set(key, saved);
      trim();
      return saved;
    },
    /** Copies one key's state to another that has none yet: a revised card keeps the user's values. */
    inherit(toKey: string, fromKey: string) {
      if (toKey === fromKey || this.get(toKey) !== EMPTY_STATE) return;
      const from = this.get(fromKey);
      if (from === EMPTY_STATE) return;
      entries.set(toKey, from);
      trim();
      persistence?.save(toKey, from);
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    update(key: string, change: (current: AnswerInteractionState) => AnswerInteractionState) {
      const next = change(this.get(key));
      entries.delete(key);
      entries.set(key, next);
      trim();
      persistence?.save(key, next);
      for (const listener of listeners) listener();
    },
  };
}

const AnswerInteractionContext = createContext<ReturnType<typeof createAnswerInteractionStore> | null>(null);

export function InteractiveAnswerStateProvider({ scopeKey, children }: { scopeKey: string; children: ReactNode }) {
  const store = useMemo(() => createAnswerInteractionStore(256, localAnswerInteractionPersistence), [scopeKey]);
  return <AnswerInteractionContext.Provider value={store}>{children}</AnswerInteractionContext.Provider>;
}

/** The interaction owner, for a revised card to inherit the previous version's values. */
export function useAnswerInteractionOwner() {
  return useContext(AnswerInteractionContext);
}

export function useAnswerInteractionState(key: string) {
  const owner = useContext(AnswerInteractionContext);
  const [standalone] = useState(createAnswerInteractionStore);
  const store = owner ?? standalone;
  const snapshot = useCallback(() => store.get(key), [store, key]);
  const state = useSyncExternalStore(store.subscribe, snapshot, snapshot);
  const update = useCallback(
    (change: (current: AnswerInteractionState) => AnswerInteractionState) => store.update(key, change),
    [store, key],
  );
  return [state, update] as const;
}
