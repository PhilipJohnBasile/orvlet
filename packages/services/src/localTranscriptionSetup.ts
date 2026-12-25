import {
  admitsTranscriptionModel,
  browseTranscriptionModels,
  transcriptionCatalogSchema,
  speechPreferencesSchema,
  speechLanguageMatches,
  type LocalTranscriptionPort,
  type TranscriptionModel,
} from "@orvlet/shared/local-transcription";

export type SetupPhase =
  | "closed"
  | "disabled"
  | "catalog"
  | "proposed"
  | "download"
  | "verification"
  | "selection"
  | "ready"
  | "error";
export interface TranscriptionSetupState {
  phase: SetupPhase;
  models: readonly TranscriptionModel[];
  modelId?: string;
  language?: string;
  installed: boolean;
  selectedModelId?: string;
  selectionUnavailable?: boolean;
  recordedTestTranscript?: string;
  failure?: "catalog" | "download" | "verification" | "selection";
  message?: string;
}

/** Ephemeral setup owner. Persistence and mutation admission belong to the platform adapter. */
export class LocalTranscriptionSetup {
  private state: TranscriptionSetupState = { phase: "closed", models: [], installed: false };
  private controller = new AbortController();
  private epoch = 0;
  private listeners = new Set<() => void>();
  private readonly ownerKey: string | undefined;
  constructor(private readonly port: LocalTranscriptionPort | undefined) {
    this.ownerKey = port?.ownerKey;
  }
  getSnapshot = (): TranscriptionSetupState => this.state;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private publish(state: TranscriptionSetupState): void {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
  private ownsPort(): boolean {
    return this.port?.ownerKey === this.ownerKey;
  }
  /** Refuse new work from an old controller before it can dispatch through a replaced port. */
  private admitOwner(): boolean {
    if (this.ownsPort()) return true;
    this.cancel();
    return false;
  }
  private begin(): { current: () => boolean; signal: AbortSignal } {
    this.controller.abort();
    this.controller = new AbortController();
    const epoch = ++this.epoch;
    const signal = this.controller.signal;
    return {
      signal,
      current: () =>
        epoch === this.epoch && !signal.aborted && this.ownsPort(),
    };
  }
  cancel = (): void => {
    this.begin();
    this.publish({ phase: "closed", models: [], installed: false });
  };
  /** Also called on owner/connection replacement; pending writes must be fenced by the adapter. */
  dispose = (): void => {
    this.cancel();
    this.listeners.clear();
  };
  async open(selectedLanguage?: string, enabled = true): Promise<void> {
    if (!this.admitOwner()) return;
    const operation = this.begin();
    this.publish({ phase: enabled ? "catalog" : "disabled", models: [], installed: false });
    if (!enabled) return;
    try {
      if (!this.port || !this.ownerKey?.trim())
        throw new Error("No verified local transcription catalog is available in this build.");
      const selected = selectedLanguage?.trim();
      const preferences = speechPreferencesSchema.parse(
        selected && selected !== "system"
          ? [selected]
          : await this.port.speechPreferences(operation.signal),
      );
      if (!operation.current()) return;
      const catalog = transcriptionCatalogSchema.parse(await this.port.catalog(operation.signal));
      if (!operation.current()) return;
      let proposal: TranscriptionModel | undefined;
      let language: string | undefined;
      for (const preference of preferences) {
        proposal = browseTranscriptionModels(catalog.models, {
          search: "",
          languages: [preference],
          installedOnly: false,
          sort: "recommendation",
          accuracyLanguage: preference,
        })[0];
        if (proposal) {
          language = proposal.languages!.find((advertised) =>
            speechLanguageMatches(preference, advertised),
          );
          break;
        }
      }
      if (!proposal || !language) {
        this.publish({ phase: "error", models: catalog.models, installed: false, failure: "catalog",
          selectedModelId: catalog.selectedModelId, selectionUnavailable: catalog.selectionUnavailable,
          recordedTestTranscript: catalog.recordedTestTranscript,
          message: preferences.length
            ? "Choose a supported spoken language in Voice settings; no verified model supports the current choice."
            : "OS speech-language preferences are unavailable. Choose a spoken language in Voice settings." });
        return;
      }
      this.publish({
        phase: "proposed",
        models: catalog.models,
        selectedModelId: catalog.selectedModelId,
        selectionUnavailable: catalog.selectionUnavailable,
        recordedTestTranscript: catalog.recordedTestTranscript,
        modelId: proposal.id,
        language,
        installed: proposal.installed,
      });
    } catch {
      if (operation.current())
        this.publish({
          phase: "error",
          models: [],
          installed: false,
          failure: "catalog",
          message:
            "The local catalog is unavailable or has no verified model for your spoken language. Retry after configuring a licensed local source.",
        });
    }
  }
  propose(modelId: string): void {
    if (!this.admitOwner()) return;
    if (!["proposed", "ready", "error"].includes(this.state.phase)) return;
    const model = this.state.models.find((entry) => entry.id === modelId);
    if (!model || !this.state.language || !admitsTranscriptionModel(model, [this.state.language]))
      return;
    this.begin();
    this.publish({
      ...this.state,
      phase: "proposed",
      modelId,
      installed: model.installed,
      failure: undefined,
      message: undefined,
    });
  }
  async download(): Promise<void> {
    if (!this.admitOwner()) return;
    if (
      !this.port ||
      !this.state.modelId ||
      this.state.installed ||
      !["proposed", "error"].includes(this.state.phase)
    )
      return;
    const operation = this.begin();
    const modelId = this.state.modelId;
    this.publish({ ...this.state, phase: "download", failure: undefined, message: undefined });
    try {
      await this.port.download(modelId, operation.signal);
      if (!operation.current()) return;
      this.publish({ ...this.state, phase: "verification" });
      if ((await this.port.verify(modelId, operation.signal)) !== true)
        throw new Error("verification");
      if (!operation.current()) return;
      this.publish({
        ...this.state,
        phase: "proposed",
        installed: true,
        models: this.state.models.map((model) =>
          model.id === modelId ? { ...model, installed: true } : model,
        ),
      });
    } catch {
      if (operation.current())
        this.fail(this.state.phase === "verification" ? "verification" : "download");
    }
  }
  async select(): Promise<void> {
    if (!this.admitOwner()) return;
    if (
      !this.port ||
      !this.state.modelId ||
      !this.state.language ||
      !this.state.installed ||
      !["proposed", "error", "ready"].includes(this.state.phase)
    )
      return;
    const operation = this.begin();
    const { modelId, language } = this.state;
    this.publish({ ...this.state, phase: "verification", failure: undefined, message: undefined });
    try {
      if ((await this.port.verify(modelId, operation.signal)) !== true)
        throw new Error("verification");
      if (!operation.current()) return;
      this.publish({ ...this.state, phase: "selection" });
      await this.port.select(modelId, language, operation.signal);
      if (operation.current())
        this.publish({ ...this.state, phase: "ready", selectedModelId: modelId, selectionUnavailable: false });
    } catch {
      if (operation.current())
        this.fail(this.state.phase === "verification" ? "verification" : "selection");
    }
  }
  private fail(failure: "download" | "verification" | "selection"): void {
    const message =
      failure === "selection"
        ? "The model is installed, but selection failed. Retry selection without downloading again."
        : failure === "verification"
          ? "The local model could not be verified. Check the installation before retrying."
          : "The local model download failed. Retry the approved download.";
    this.publish({ ...this.state, phase: "error", failure, message });
  }
}
