import {
  ProviderConfigMap,
  ProviderTemplateMap,
  type ModelConfigRules,
} from "./config/index.js";

export interface ProviderSource<TSnapshot> {
  read(): Promise<TSnapshot>;
  onDidChange(listener: (reason: string) => void): () => void;
}

export interface ProviderConfigSnapshot {
  readonly revision: string;
  readonly orvletBuiltinRevision: string;
  readonly personalRevision: string;
  readonly orvletBuiltinProviders: ProviderConfigMap;
  readonly orvletBuiltinProviderTemplates: ProviderTemplateMap;
  readonly personalProviders: ProviderConfigMap;
  readonly orvletBuiltinModelRules: ModelConfigRules;
  readonly personalModels: ModelConfigRules;
  readonly personalProviderOrder?: readonly string[];
}
