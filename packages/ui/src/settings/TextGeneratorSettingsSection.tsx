// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Settings -> Models -> Text Generators (specs/text-generators.md, WS-2E).
 * Configures lightweight non-agent model-API text generators for thread titles, commit messages,
 * PR descriptions, and voice transcript cleanup, with live `"Reply with OK."` testing.
 */
import { useMemo, useState } from "react";
import { CheckCircle2, Play, Plus, Trash2, TriangleAlert } from "lucide-react";
import {
  DEFAULT_TEXT_GENERATORS_SETTINGS,
  TEXT_GENERATOR_DEFAULT_BASE_URLS,
  TEXT_GENERATOR_KINDS,
  TEXT_GENERATOR_KIND_LABELS,
  TEXT_GENERATOR_PURPOSES,
  TEXT_GENERATOR_PURPOSE_LABELS,
  textGeneratorConfigSchema,
  type TextGeneratorConfig,
  type TextGeneratorKind,
  type TextGeneratorPurpose,
  type TextGeneratorsSettings,
} from "@orvlet/shared/text-generators";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import {
  runDefaultTextGeneratorTest,
  type TextGeneratorTestResult,
} from "@/settings/textGeneratorTestHelper.js";

export type { TextGeneratorTestResult };

export interface TextGeneratorSettingsSectionProps {
  /** Controlled override for tests or embedded hosts. */
  value?: TextGeneratorsSettings;
  onChange?: (next: TextGeneratorsSettings) => void | Promise<void>;
  /** Executes the live `"Reply with OK."` test check for one generator config. */
  onTestGenerator?: (config: TextGeneratorConfig) => Promise<TextGeneratorTestResult>;
}

const UNASSIGNED_VALUE = "__default__";

export function TextGeneratorSettingsSection(props: TextGeneratorSettingsSectionProps = {}) {
  if (props.value !== undefined) {
    return (
      <TextGeneratorSettingsView
        current={props.value}
        onSave={(next) => {
          if (props.onChange) {
            void Promise.resolve(props.onChange(next)).catch((error: unknown) =>
              logger.warn("[text-generators] could not save settings", error),
            );
          }
        }}
        onTestGenerator={props.onTestGenerator}
      />
    );
  }
  return <ConnectedTextGeneratorSettingsSection {...props} />;
}

function ConnectedTextGeneratorSettingsSection({
  onChange,
  onTestGenerator,
}: TextGeneratorSettingsSectionProps) {
  const settingsApi = useSettings();
  const current: TextGeneratorsSettings =
    settingsApi.settings?.textGenerators ?? DEFAULT_TEXT_GENERATORS_SETTINGS;
  return (
    <TextGeneratorSettingsView
      current={current}
      onSave={(next) => {
        if (onChange) {
          void Promise.resolve(onChange(next)).catch((error: unknown) =>
            logger.warn("[text-generators] could not save settings", error),
          );
          return;
        }
        void settingsApi.update({ textGenerators: next }).catch((error: unknown) =>
          logger.warn("[text-generators] could not save settings", error),
        );
      }}
      onTestGenerator={onTestGenerator}
    />
  );
}

function TextGeneratorSettingsView({
  current,
  onSave,
  onTestGenerator,
}: {
  current: TextGeneratorsSettings;
  onSave: (next: TextGeneratorsSettings) => void;
  onTestGenerator?: (config: TextGeneratorConfig) => Promise<TextGeneratorTestResult>;
}) {
  const [name, setName] = useState("");
  const [kind, setKind] = useState<TextGeneratorKind>("ollama");
  const [baseUrl, setBaseUrl] = useState(TEXT_GENERATOR_DEFAULT_BASE_URLS.ollama);
  const [model, setModel] = useState("");
  const [apiKeyRef, setApiKeyRef] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, TextGeneratorTestResult>>({});
  const hostTextGenerator = useOptionalServices()?.textGeneratorService;

  const persist = onSave;

  const enabledGenerators = useMemo(
    () => current.generators.filter((generator) => generator.enabled),
    [current.generators],
  );

  const handleAdd = () => {
    setFormError(null);
    const rawId = name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/gu, "-")
      .replace(/^-+|-+$/gu, "");
    const id = rawId || `gen-${current.generators.length + 1}`;
    if (current.generators.some((entry) => entry.id === id)) {
      setFormError(`A generator with id "${id}" already exists.`);
      return;
    }
    const candidate = textGeneratorConfigSchema.safeParse({
      id,
      name: name.trim(),
      kind,
      baseUrl: baseUrl.trim(),
      model: model.trim(),
      ...(apiKeyRef.trim() ? { apiKeyRef: apiKeyRef.trim() } : {}),
      enabled: true,
    });
    if (!candidate.success) {
      setFormError(candidate.error.issues[0]?.message ?? "Check the generator fields.");
      return;
    }
    persist({
      ...current,
      generators: [...current.generators, candidate.data],
    });
    setName("");
    setModel("");
    setApiKeyRef("");
  };

  const handleRemove = (id: string) => {
    const nextPurposes = { ...current.purposes };
    for (const purpose of TEXT_GENERATOR_PURPOSES) {
      if (nextPurposes[purpose] === id) delete nextPurposes[purpose];
    }
    persist({
      generators: current.generators.filter((entry) => entry.id !== id),
      purposes: nextPurposes,
    });
  };

  const handlePurposeChange = (purpose: TextGeneratorPurpose, selectedId: string) => {
    const nextPurposes = { ...current.purposes };
    if (selectedId === UNASSIGNED_VALUE) delete nextPurposes[purpose];
    else nextPurposes[purpose] = selectedId;
    persist({ ...current, purposes: nextPurposes });
  };

  const handleTest = async (config: TextGeneratorConfig) => {
    setTestingId(config.id);
    try {
      const runner =
        onTestGenerator ??
        (hostTextGenerator
          ? (target: TextGeneratorConfig) => hostTextGenerator.testGenerator(target)
          : runDefaultTextGeneratorTest);
      const outcome = await runner(config);
      setTestResults((prev) => ({ ...prev, [config.id]: outcome }));
    } finally {
      setTestingId((prev) => (prev === config.id ? null : prev));
    }
  };

  return (
    <section
      className="flex flex-col gap-4 rounded-xl border border-border bg-card p-4"
      data-testid="settings-text-generators"
    >
      <div>
        <h3 className="text-ui-lg font-medium text-foreground">Lightweight text generators</h3>
        <p className="mt-1 text-ui-sm text-foreground-subtle">
          Route short utility prompts (thread titles, commit messages, PR summaries, and voice cleanup) directly to fast local or API models without starting an agent session.
        </p>
      </div>

      {current.generators.length > 0 ? (
        <ul className="flex flex-col gap-2" data-testid="settings-text-generators-list">
          {current.generators.map((generator) => {
            const result = testResults[generator.id];
            return (
              <li
                key={generator.id}
                className="flex flex-col gap-2 rounded-lg border border-border bg-surface p-3"
                data-testid={`text-generator-row-${generator.id}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-ui-base font-medium text-foreground">
                        {generator.name}
                      </span>
                      <span className="rounded bg-background-alt px-1.5 py-0.5 text-ui-xs text-foreground-subtle">
                        {TEXT_GENERATOR_KIND_LABELS[generator.kind]}
                      </span>
                      {generator.apiKeyRef ? (
                        <span className="rounded bg-background-alt px-1.5 py-0.5 font-mono text-ui-xs text-foreground-subtlest">
                          Secret ref set
                        </span>
                      ) : null}
                    </div>
                    <div className="mt-0.5 truncate font-mono text-ui-xs text-foreground-subtle">
                      {generator.model} · {generator.baseUrl}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={testingId === generator.id}
                      data-testid={`text-generator-test-${generator.id}`}
                      onClick={() => void handleTest(generator)}
                    >
                      <Play className="size-3.5" />
                      {testingId === generator.id ? "Testing…" : "Test"}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      aria-label={`Remove ${generator.name}`}
                      data-testid={`text-generator-remove-${generator.id}`}
                      onClick={() => handleRemove(generator.id)}
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                </div>
                {result ? (
                  <p
                    className={`flex items-center gap-1.5 text-ui-xs ${result.ok ? "text-success" : "text-destructive"}`}
                    data-testid={`text-generator-test-result-${generator.id}`}
                  >
                    {result.ok ? (
                      <>
                        <CheckCircle2 className="size-3.5 shrink-0" />
                        {`OK (${result.latencyMs} ms): ${result.reply ?? "OK"}`}
                      </>
                    ) : (
                      <>
                        <TriangleAlert className="size-3.5 shrink-0" />
                        {result.error ?? "Test failed."}
                      </>
                    )}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="text-ui-sm text-foreground-subtlest">
          No dedicated text generators configured yet. Add one below to offload utility prompts.
        </p>
      )}

      <div className="grid gap-2 rounded-lg border border-border bg-surface p-3 sm:grid-cols-2">
        <Input
          aria-label="Generator name"
          placeholder="Name (e.g. Local Qwen Fast)"
          value={name}
          onChange={(event) => setName(event.target.value)}
          data-testid="text-generator-name"
        />
        <Select
          value={kind}
          onValueChange={(nextKind) => {
            const typed = nextKind as TextGeneratorKind;
            setKind(typed);
            setBaseUrl(TEXT_GENERATOR_DEFAULT_BASE_URLS[typed]);
          }}
        >
          <SelectTrigger aria-label="Generator provider kind" data-testid="text-generator-kind">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {TEXT_GENERATOR_KINDS.map((entry) => (
              <SelectItem key={entry} value={entry}>
                {TEXT_GENERATOR_KIND_LABELS[entry]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Input
          aria-label="Base URL"
          placeholder="http://127.0.0.1:11434"
          value={baseUrl}
          onChange={(event) => setBaseUrl(event.target.value)}
          data-testid="text-generator-base-url"
        />
        <Input
          aria-label="Model ID"
          placeholder="Model ID (e.g. qwen2.5:3b, gpt-4o-mini)"
          value={model}
          onChange={(event) => setModel(event.target.value)}
          data-testid="text-generator-model"
        />
        <Input
          aria-label="API key secret reference"
          placeholder="Optional secret ref (op://vault/item/key or cmd://...)"
          value={apiKeyRef}
          onChange={(event) => setApiKeyRef(event.target.value)}
          data-testid="text-generator-api-key-ref"
          className="sm:col-span-2"
        />
        {formError ? (
          <p role="alert" className="text-ui-sm text-destructive sm:col-span-2">
            {formError}
          </p>
        ) : null}
        <div className="flex justify-end sm:col-span-2">
          <Button type="button" size="sm" onClick={handleAdd} data-testid="text-generator-add">
            <Plus className="size-3.5" />
            Add generator
          </Button>
        </div>
      </div>

      <div className="grid gap-2 border-t border-border pt-3 sm:grid-cols-2" data-testid="text-generator-purposes">
        {TEXT_GENERATOR_PURPOSES.map((purpose) => (
          <div key={purpose} className="flex flex-col gap-1">
            <span className="text-ui-sm text-foreground">{TEXT_GENERATOR_PURPOSE_LABELS[purpose]}</span>
            <Select
              value={current.purposes[purpose] || UNASSIGNED_VALUE}
              onValueChange={(val) => handlePurposeChange(purpose, val)}
            >
              <SelectTrigger
                aria-label={`${TEXT_GENERATOR_PURPOSE_LABELS[purpose]} generator`}
                data-testid={`text-generator-purpose-${purpose}`}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={UNASSIGNED_VALUE}>Default (session model)</SelectItem>
                {enabledGenerators.map((gen) => (
                  <SelectItem key={gen.id} value={gen.id}>
                    {gen.name} ({gen.model})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ))}
      </div>
    </section>
  );
}
