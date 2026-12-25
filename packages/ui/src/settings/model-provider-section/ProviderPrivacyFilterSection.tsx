/**
 * Privacy filter of a provider (specs/privacy-filter.md, "Interface"): redacts secrets and personal
 * data before a request leaves this Mac and restores them in answers and tool calls. Offered for
 * cloud providers; a provider on this Mac or the local network shows one line and the forwarding
 * checkbox instead.
 */
import { useCallback, useEffect, useId, useState } from "react";
import { ShieldCheckIcon } from "lucide-react";
import { resolvePrivacyFilterPolicy, type ProviderPrivacyFilterConfig } from "@orvlet/provider";
import {
  PRIVACY_FILTER_CATEGORIES,
  PRIVACY_FILTER_CATEGORY_LABEL,
  PRIVACY_FILTER_DEFAULT_NEURAL_CATEGORIES,
  PRIVACY_FILTER_MAX_TERMS,
  PRIVACY_FILTER_NEURAL_CATEGORIES,
  PRIVACY_FILTER_REGION_PRESETS,
  normalizePrivacyFilterTerms,
  privacyFilterRegionPreview,
  type PrivacyFilterBuiltinCategory,
  type PrivacyFilterNeuralCategory,
} from "@orvlet/shared/privacy-filter";
import { Input } from "@/components/ui/input.js";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Switch } from "@/components/ui/switch.js";
import { Textarea } from "@/components/ui/textarea.js";
import type { ProviderSettingsFormProvider } from "@/lib/providerSettingsFormTypes.js";

/** Parses the terms box: one term per line, trimmed, de-duplicated, at most 200. */
export function parsePrivacyFilterTerms(text: string): string[] {
  return normalizePrivacyFilterTerms(text.split(/\r?\n/));
}

/** The next stored value after a change; `null` clears the field when nothing is left to keep. */
export function nextPrivacyFilterConfig(
  current: ProviderPrivacyFilterConfig | null | undefined,
  change: Partial<ProviderPrivacyFilterConfig>,
): ProviderPrivacyFilterConfig | null {
  const merged: ProviderPrivacyFilterConfig = { enabled: false, ...current, ...change };
  const categories = merged.categories ?? null;
  const terms = merged.terms && merged.terms.length > 0 ? merged.terms : null;
  const next: ProviderPrivacyFilterConfig = {
    enabled: merged.enabled,
    ...(categories && categories.length < PRIVACY_FILTER_CATEGORIES.length ? { categories } : {}),
    ...(merged.regions && merged.regions.length > 0 ? { regions: merged.regions } : {}),
    ...(terms ? { terms } : {}),
    ...(merged.endpointLocality === "remote" ? { endpointLocality: "remote" as const } : {}),
    ...(merged.neural ? { neural: merged.neural } : {}),
  };
  const isDefault =
    !next.enabled && !next.categories && !next.regions && !next.terms && next.endpointLocality === undefined && !next.neural;
  return isDefault ? null : next;
}

export function ProviderPrivacyFilterSection({
  provider,
  readOnly,
  onSave,
}: {
  provider: ProviderSettingsFormProvider;
  readOnly?: boolean;
  onSave: (patch: { privacyFilter: ProviderPrivacyFilterConfig | null }) => Promise<void>;
}) {
  const config = provider.config.api?.privacyFilter ?? null;
  const policy = resolvePrivacyFilterPolicy(provider.config.api);
  const savedTerms = (config?.terms ?? []).join("\n");
  const [termsText, setTermsText] = useState(savedTerms);
  const savedCheckpoint = config?.neural?.checkpoint ?? "";
  const [checkpointText, setCheckpointText] = useState(savedCheckpoint);
  useEffect(() => setCheckpointText(savedCheckpoint), [savedCheckpoint]);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => setTermsText(savedTerms), [savedTerms]);

  const save = useCallback(
    async (change: Partial<ProviderPrivacyFilterConfig>) => {
      setSaving(true);
      setError(null);
      try {
        await onSave({ privacyFilter: nextPrivacyFilterConfig(config, change) });
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "The privacy filter was not saved.");
      } finally {
        setSaving(false);
      }
    },
    [config, onSave],
  );

  const forwardingLabel = "This endpoint forwards requests off this Mac (for example a cloud gateway)";
  const forwardingCheckboxId = useId();
  const forwardingToggle = (
    <label htmlFor={forwardingCheckboxId} className="flex items-start gap-2 text-ui-sm text-foreground-subtle">
      <Checkbox
        id={forwardingCheckboxId}
        aria-label={forwardingLabel}
        data-testid="model-provider-privacy-forwarding"
        checked={config?.endpointLocality === "remote"}
        disabled={readOnly || saving}
        onCheckedChange={(checked) => void save({ endpointLocality: checked === true ? "remote" : null })}
        className="mt-0.5"
      />
      <span>{forwardingLabel}</span>
    </label>
  );

  if (!policy.remoteEndpoint) {
    return (
      <div
        className="space-y-2 border-t border-border pt-4"
        data-testid="model-provider-privacy-filter"
      >
        <div className="flex items-center gap-2 text-ui-base font-medium text-foreground">
          <ShieldCheckIcon className="size-4 text-foreground-subtle" aria-hidden />
          Requests stay on this Mac or your local network
        </div>
        {forwardingToggle}
        {error ? <p className="text-ui-caption text-destructive">{error}</p> : null}
      </div>
    );
  }

  const enabledCategories = new Set<PrivacyFilterBuiltinCategory>(policy.categories);
  const enabled = config?.enabled === true;
  return (
    <div
      className="space-y-3 border-t border-border pt-4"
      data-testid="model-provider-privacy-filter"
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2 text-ui-base font-medium text-foreground">
            <ShieldCheckIcon className="size-4" aria-hidden />
            Privacy filter
          </div>
          <p className="mt-1 text-ui-caption text-foreground-subtle">
            Redact secrets and personal data before requests leave this Mac. The model sees
            placeholders such as [EMAIL_1]; answers and tool calls get the real values back. The
            mapping is kept in memory only. Covers model requests from Orvlet&apos;s agent.
          </p>
        </div>
        <Switch
          data-testid="model-provider-privacy-filter-switch"
          aria-label="Redact secrets and personal data before requests leave this Mac"
          checked={enabled}
          disabled={readOnly || saving}
          onCheckedChange={(checked) => void save({ enabled: checked })}
        />
      </div>
      {enabled ? (
        <>
          <RegionPresets
            config={config}
            policyCategories={policy.categories}
            disabled={readOnly === true || saving}
            onSave={(regions) => void save({ regions, categories: null })}
          />
          <fieldset className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
            <legend className="mb-1 text-ui-base text-foreground-subtle">Redact</legend>
            {PRIVACY_FILTER_CATEGORIES.map((category) => (
              <label key={category} className="flex items-center gap-2 text-ui-base">
                <Checkbox
                  data-testid={`model-provider-privacy-category-${category}`}
                  checked={enabledCategories.has(category)}
                  disabled={readOnly || saving}
                  onCheckedChange={(checked) => {
                    const next = PRIVACY_FILTER_CATEGORIES.filter((item) =>
                      item === category ? checked === true : enabledCategories.has(item),
                    );
                    void save({ categories: next, regions: null });
                  }}
                />
                {PRIVACY_FILTER_CATEGORY_LABEL[category]}
              </label>
            ))}
          </fieldset>
          <div>
            <label
              htmlFor={`provider-privacy-terms-${provider.providerId}`}
              className="mb-1 block text-ui-base text-foreground-subtle"
            >
              Your terms (for example client names), one per line
            </label>
            <Textarea
              id={`provider-privacy-terms-${provider.providerId}`}
              data-testid="model-provider-privacy-terms"
              className="min-h-16 text-ui-base"
              value={termsText}
              readOnly={readOnly}
              disabled={saving}
              placeholder={"Acme Corporation\nProject Falcon"}
              onChange={(event) => setTermsText(event.target.value)}
            />
            <div className="mt-1 flex items-center justify-between gap-2">
              <p className="text-ui-caption text-foreground-subtle">
                Matched as whole words, ignoring case. At most {PRIVACY_FILTER_MAX_TERMS}.
              </p>
              {termsText !== savedTerms && !readOnly ? (
                <Button
                  type="button"
                  size="sm"
                  disabled={saving}
                  data-testid="model-provider-privacy-terms-save"
                  onClick={() => void save({ terms: parsePrivacyFilterTerms(termsText) })}
                >
                  Save terms
                </Button>
              ) : null}
            </div>
          </div>
          <NeuralLaneSettings
            neural={config?.neural ?? null}
            checkpointText={checkpointText}
            onCheckpointText={setCheckpointText}
            disabled={readOnly === true || saving}
            onSave={(neural) => void save({ neural })}
          />
        </>
      ) : null}
      {config?.endpointLocality === "remote" ? forwardingToggle : null}
      {error ? <p className="text-ui-caption text-destructive">{error}</p> : null}
    </div>
  );
}

/**
 * The region picker (specs/privacy-filter.md, "Regional presets"): choosing one or more regions
 * turns their identifier formats on and shows, with masked samples, what will be replaced before
 * anything is sent. Choosing a category by hand switches back to a custom selection.
 */
function RegionPresets({
  config,
  policyCategories,
  disabled,
  onSave,
}: {
  config: ProviderPrivacyFilterConfig | null;
  policyCategories: readonly PrivacyFilterBuiltinCategory[];
  disabled: boolean;
  onSave: (regions: ProviderPrivacyFilterConfig["regions"]) => void;
}) {
  const selected = new Set(config?.regions ?? []);
  const previews = PRIVACY_FILTER_REGION_PRESETS.filter((preset) => selected.has(preset.id)).map((preset) =>
    privacyFilterRegionPreview(preset.id),
  );
  return (
    <fieldset className="space-y-2 border-t border-border pt-3" data-testid="model-provider-privacy-regions">
      <legend className="text-ui-base text-foreground-subtle">Regions</legend>
      <p className="text-ui-caption text-foreground-subtle">
        Pick the places whose identifier formats should be masked. Each preset also keeps the generic
        secret, e-mail, phone, card and IP checks; choosing no region checks every built-in format.
      </p>
      <div className="flex flex-wrap gap-1.5">
        {PRIVACY_FILTER_REGION_PRESETS.map((preset) => {
          const active = selected.has(preset.id);
          return (
            <Button
              key={preset.id}
              type="button"
              size="sm"
              variant={active ? "secondary" : "outline"}
              aria-pressed={active}
              disabled={disabled}
              data-testid={`model-provider-privacy-region-${preset.id}`}
              onClick={() => {
                const next = new Set(selected);
                if (next.has(preset.id)) next.delete(preset.id);
                else next.add(preset.id);
                onSave(next.size > 0 ? [...next] : null);
              }}
            >
              {preset.label}
            </Button>
          );
        })}
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={disabled || (selected.size === 0 && !config?.categories)}
          data-testid="model-provider-privacy-regions-all"
          onClick={() => onSave(null)}
        >
          Every built-in format
        </Button>
      </div>
      <div className="space-y-2" data-testid="model-provider-privacy-region-preview">
        {previews.length > 0 ? (
          previews.map((preview) => (
            <div key={preview.id} className="rounded-md border border-border/60 px-2 py-1.5">
              <p className="text-ui-sm text-foreground">{preview.label} masks</p>
              <p className="text-ui-caption text-foreground-subtle">{preview.masks.join(" · ")}</p>
              {preview.samples.map((sample) => (
                <p key={sample.before} className="font-mono text-ui-caption text-foreground-subtle" data-testid={`model-provider-privacy-region-sample-${preview.id}`}>
                  {sample.after}
                </p>
              ))}
            </div>
          ))
        ) : (
          <p className="text-ui-caption text-foreground-subtle">
            Before sending, this provider masks: {policyCategories.map((category) => PRIVACY_FILTER_CATEGORY_LABEL[category]).join(" · ")}.
          </p>
        )}
      </div>
    </fieldset>
  );
}

type NeuralConfig = NonNullable<ProviderPrivacyFilterConfig["neural"]>;

/** The neural lane after a change in its settings; `null` when no folder is known yet. */
export function nextNeuralLaneConfig(
  neural: NeuralConfig | null,
  checkpoint: string,
  change: Partial<NeuralConfig>,
): NeuralConfig | null {
  const merged = { enabled: neural?.enabled ?? false, checkpoint: neural?.checkpoint ?? checkpoint, ...neural, ...change };
  return merged.checkpoint ? merged : null;
}

/**
 * The optional local neural lane (specs/privacy-filter.md, "Neural detection"): a token classifier
 * the Orvlet Engine runs on this Mac finds names, places, organizations and other ID numbers the
 * built-in detectors cannot recognise by shape.
 */
function NeuralLaneSettings({
  neural,
  checkpointText,
  onCheckpointText,
  disabled,
  onSave,
}: {
  neural: NeuralConfig | null;
  checkpointText: string;
  onCheckpointText: (value: string) => void;
  disabled: boolean;
  onSave: (neural: NeuralConfig | null) => void;
}) {
  const checkpoint = checkpointText.trim();
  const validCheckpoint = checkpoint.startsWith("/") && checkpoint.length >= 2;
  const categories = new Set<PrivacyFilterNeuralCategory>(neural?.categories ?? PRIVACY_FILTER_DEFAULT_NEURAL_CATEGORIES);
  const save = (change: Partial<NeuralConfig>) => onSave(nextNeuralLaneConfig(neural, checkpoint, change));
  return (
    <fieldset className="space-y-2 border-t border-border pt-3" data-testid="model-provider-privacy-neural">
      <label className="flex items-start gap-2 text-ui-base">
        <Checkbox
          data-testid="model-provider-privacy-neural-switch"
          checked={neural?.enabled === true}
          disabled={disabled || (!neural && !validCheckpoint)}
          onCheckedChange={(checked) => save({ enabled: checked === true, checkpoint: neural?.checkpoint ?? checkpoint })}
          className="mt-0.5"
        />
        <span>
          Also detect names, places and other identifiers with a local model
          <span className="block text-ui-caption text-foreground-subtle">
            A token classifier runs on this Mac in the Orvlet Engine. If it cannot run, nothing is sent unless you
            allow sending with the built-in detectors only below.
          </span>
        </span>
      </label>
      <div className="flex items-center gap-2">
        <Input
          data-testid="model-provider-privacy-neural-checkpoint"
          aria-label="Token classifier folder"
          className="h-8 flex-1 font-mono text-ui-sm"
          placeholder="/Users/you/.orvlet/models/gravitee-io--bert-small-pii-detection"
          value={checkpointText}
          disabled={disabled}
          onChange={(event) => onCheckpointText(event.target.value)}
        />
        {checkpoint !== (neural?.checkpoint ?? "") ? (
          <Button
            type="button"
            size="sm"
            disabled={disabled || !validCheckpoint}
            data-testid="model-provider-privacy-neural-checkpoint-save"
            onClick={() => save({ checkpoint })}
          >
            Save folder
          </Button>
        ) : null}
      </div>
      {neural?.enabled ? (
        <label className="flex items-start gap-2 text-ui-base">
          <Checkbox
            data-testid="model-provider-privacy-neural-required"
            checked={neural.requireDetection !== false}
            disabled={disabled}
            onCheckedChange={(checked) => save({ requireDetection: checked === true ? null : false })}
            className="mt-0.5"
          />
          <span>
            Don&apos;t send if names can&apos;t be detected
            <span className="block text-ui-caption text-foreground-subtle">
              On by default. If the local model cannot run, the request is refused and nothing is sent. Turn this off
              to send it masked by the built-in detectors only; the turn then shows that names may have been sent.
            </span>
          </span>
        </label>
      ) : null}
      {neural?.enabled ? (
        <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
          {PRIVACY_FILTER_NEURAL_CATEGORIES.map((category) => (
            <label key={category} className="flex items-center gap-2 text-ui-base">
              <Checkbox
                data-testid={`model-provider-privacy-neural-category-${category}`}
                checked={categories.has(category)}
                disabled={disabled}
                onCheckedChange={(checked) =>
                  save({
                    categories: PRIVACY_FILTER_NEURAL_CATEGORIES.filter((item) =>
                      item === category ? checked === true : categories.has(item),
                    ),
                  })
                }
              />
              {PRIVACY_FILTER_CATEGORY_LABEL[category]}
            </label>
          ))}
        </div>
      ) : null}
    </fieldset>
  );
}
