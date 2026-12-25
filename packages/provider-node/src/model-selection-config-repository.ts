import type { ModelSelection, PersonalProviderConfigRepository } from "@orvlet/provider";
import type { ModelRole, ModelRoleDefaults } from "@orvlet/shared/model-selection";
import {
  emptyPredictiveOutcomeHistory,
  recordPredictiveOutcome,
  type PredictiveOutcomeHistory,
  type PredictiveOutcomeRecord,
  type PredictiveRoutingSetting,
} from "@orvlet/shared/predictive-routing";

export interface NodeModelSelectionConfigRepositoryOptions {
  readonly personalRepository: PersonalProviderConfigRepository;
}

/** The selection is only one field of the Personal document; IO, locking and failure notification are owned by the same repository. */
export class NodeModelSelectionConfigRepository {
  readonly #personal: PersonalProviderConfigRepository;
  readonly #subscriptions = new Set<() => void>();
  #disposed = false;

  constructor(options: NodeModelSelectionConfigRepositoryOptions) {
    this.#personal = options.personalRepository;
  }

  async read(): Promise<ModelSelection | undefined> {
    this.#assertNotDisposed();
    return (await this.#personal.read()).defaultModelSelection;
  }

  async saveConfiguredDefault(
    selection: ModelSelection | undefined,
  ): Promise<ModelSelection | undefined> {
    this.#assertNotDisposed();
    const snapshot = await this.#personal.update((current) => ({
      ...current,
      defaultModelSelection: selection,
    }));
    return snapshot.defaultModelSelection;
  }

  /** Live predictive routing (row 1595); undefined means off. */
  async readPredictiveRouting(): Promise<PredictiveRoutingSetting | undefined> {
    this.#assertNotDisposed();
    return (await this.#personal.read()).predictiveRouting;
  }

  /** Outcome history for predictive ranking (row 1595); absent in the document means empty. */
  async readPredictiveOutcomeHistory(): Promise<PredictiveOutcomeHistory> {
    this.#assertNotDisposed();
    return (await this.#personal.read()).predictiveOutcomeHistory ?? emptyPredictiveOutcomeHistory();
  }

  /** Folds one observed routed-turn outcome into the stored history; returns the stored history. */
  async recordPredictiveOutcome(record: PredictiveOutcomeRecord): Promise<PredictiveOutcomeHistory> {
    this.#assertNotDisposed();
    const snapshot = await this.#personal.update((current) => ({
      ...current,
      predictiveOutcomeHistory: recordPredictiveOutcome(
        current.predictiveOutcomeHistory ?? emptyPredictiveOutcomeHistory(),
        record,
      ),
    }));
    return snapshot.predictiveOutcomeHistory ?? emptyPredictiveOutcomeHistory();
  }

  async savePredictiveRouting(
    setting: PredictiveRoutingSetting | undefined,
  ): Promise<PredictiveRoutingSetting | undefined> {
    this.#assertNotDisposed();
    const snapshot = await this.#personal.update((current) => ({
      ...current,
      predictiveRouting: setting,
    }));
    return snapshot.predictiveRouting;
  }

  async readRoleDefaults(): Promise<ModelRoleDefaults> {
    this.#assertNotDisposed();
    return (await this.#personal.read()).modelRoleDefaults ?? {};
  }

  /** Sets or clears (undefined) one role; the other roles and the chat default are kept. */
  async saveRoleDefault(
    role: ModelRole,
    selection: ModelSelection | undefined,
  ): Promise<ModelRoleDefaults> {
    this.#assertNotDisposed();
    const snapshot = await this.#personal.update((current) => {
      const next: Record<string, ModelSelection> = {};
      for (const [key, value] of Object.entries(current.modelRoleDefaults ?? {})) {
        if (value && key !== role) next[key] = value;
      }
      if (selection) next[role] = selection;
      return {
        ...current,
        modelRoleDefaults: Object.keys(next).length > 0 ? (next as ModelRoleDefaults) : undefined,
      };
    });
    return snapshot.modelRoleDefaults ?? {};
  }

  onDidChange(listener: (reason: string) => void): () => void {
    this.#assertNotDisposed();
    const unsubscribe = this.#personal.onDidChange(listener);
    const dispose = () => {
      this.#subscriptions.delete(dispose);
      unsubscribe();
    };
    this.#subscriptions.add(dispose);
    return dispose;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const dispose of this.#subscriptions) dispose();
    // Do not destroy the shared Personal repository; it is still managed by the Config Runtime lifecycle.
  }

  #assertNotDisposed(): void {
    if (this.#disposed) throw new Error("NodeModelSelectionConfigRepository already dispose");
  }
}
