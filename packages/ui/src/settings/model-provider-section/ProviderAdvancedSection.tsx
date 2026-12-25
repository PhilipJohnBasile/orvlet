import { useCallback, useEffect, useState, type KeyboardEvent } from "react";
import { ChevronRight } from "lucide-react";
import {
  isLocalNetworkProviderBaseUrl,
  LOCAL_PROVIDER_RESPONSE_TIMEOUT_MS,
  CLOUD_PROVIDER_RESPONSE_TIMEOUT_MS,
  PROVIDER_RESPONSE_TIMEOUT_MAX_MS,
  PROVIDER_RESPONSE_TIMEOUT_MIN_MS,
  type ProviderConfigObject,
} from "@orvlet/provider";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import { TECHNICAL_INPUT_ATTRIBUTES } from "@/lib/technicalInputAttributes.js";
import type { ProviderSettingsFormProvider } from "@/lib/providerSettingsFormTypes.js";
import { ParallelRequestsField } from "./ProviderParallelRequestsField.js";
import { ProviderClientCertificateField } from "./ProviderClientCertificateField.js";
import { ProviderRequestOptionsField } from "./ProviderRequestOptionsField.js";

type ProviderApiObject = NonNullable<ProviderConfigObject["api"]>;
export type ProviderApiPatch = Partial<
  Pick<
    ProviderApiObject,
    "headers" | "responseTimeoutMs" | "maxParallelRequests" | "privacyFilter" | "baseUrl" | "requestOptions" | "clientCertFile" | "clientKeyFile"
  >
>;

const MS_PER_MINUTE = 60_000;
// RFC 9110 token characters for a field name.
const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** Applies an API patch to both the effective view and the personal overlay that is saved. */
export function withProviderApiPatch(
  provider: ProviderSettingsFormProvider,
  patch: ProviderApiPatch,
): ProviderSettingsFormProvider {
  return {
    ...provider,
    config: { ...provider.config, api: { ...provider.config.api, ...patch } },
    personalConfig: {
      ...provider.personalConfig,
      api: { ...provider.personalConfig.api, ...patch },
    },
  };
}

export function formatTimeoutMinutes(ms: number): string {
  const minutes = ms / MS_PER_MINUTE;
  return Number.isInteger(minutes) ? String(minutes) : minutes.toFixed(2).replace(/0+$/, "");
}

/** Parses the minutes field: empty clears the override (null); invalid input returns an error. */
export function parseResponseTimeoutMinutes(
  value: string,
): { ok: true; ms: number | null } | { ok: false; error: string } {
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, ms: null };
  const minutes = Number(trimmed);
  if (!Number.isFinite(minutes)) return { ok: false, error: "Enter a number of minutes." };
  const ms = Math.round(minutes * MS_PER_MINUTE);
  if (ms < PROVIDER_RESPONSE_TIMEOUT_MIN_MS || ms > PROVIDER_RESPONSE_TIMEOUT_MAX_MS) {
    return { ok: false, error: "Use a value between 1 second and 24 hours (1440 minutes)." };
  }
  return { ok: true, ms };
}

/** Parses `Name: value` lines. Values are secrets and are never echoed back in errors. */
export function parseCustomHeaders(
  text: string,
): { ok: true; headers: Record<string, string> } | { ok: false; error: string } {
  const headers: Record<string, string> = {};
  const seen = new Set<string>();
  const lines = text.split(/\r?\n/);
  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.trim();
    if (!line) continue;
    const separator = line.indexOf(":");
    if (separator <= 0) {
      return { ok: false, error: `Line ${index + 1}: use the form Name: value.` };
    }
    const name = line.slice(0, separator).trim();
    const headerValue = line.slice(separator + 1).trim();
    if (!HEADER_NAME_PATTERN.test(name)) {
      return { ok: false, error: `Line ${index + 1}: the header name is not valid.` };
    }
    if (!headerValue) return { ok: false, error: `Line ${index + 1}: the value is empty.` };
    const key = name.toLowerCase();
    if (seen.has(key)) return { ok: false, error: `Line ${index + 1}: ${name} is repeated.` };
    seen.add(key);
    headers[name] = headerValue;
  }
  if (seen.size === 0) return { ok: false, error: "Add at least one header, or cancel." };
  return { ok: true, headers };
}

function ResponseTimeoutField({
  provider,
  readOnly,
  onSave,
}: {
  provider: ProviderSettingsFormProvider;
  readOnly?: boolean;
  onSave: (patch: ProviderApiPatch) => Promise<void>;
}) {
  const configured = provider.config.api?.responseTimeoutMs ?? null;
  const local = isLocalNetworkProviderBaseUrl(provider.config.api?.baseUrl);
  const defaultMs = local ? LOCAL_PROVIDER_RESPONSE_TIMEOUT_MS : CLOUD_PROVIDER_RESPONSE_TIMEOUT_MS;
  const savedText = configured === null ? "" : formatTimeoutMinutes(configured);
  const [value, setValue] = useState(savedText);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => setValue(savedText), [savedText]);

  const commit = useCallback(async () => {
    const parsed = parseResponseTimeoutMinutes(value);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    setError(null);
    if (parsed.ms === configured) return;
    setSaving(true);
    try {
      await onSave({ responseTimeoutMs: parsed.ms });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The timeout was not saved.");
    } finally {
      setSaving(false);
    }
  }, [configured, onSave, value]);

  return (
    <div>
      <label
        htmlFor={`provider-response-timeout-${provider.providerId}`}
        className="mb-1 block text-ui-base text-foreground-subtle"
      >
        Response timeout (minutes)
      </label>
      <Input
        {...TECHNICAL_INPUT_ATTRIBUTES}
        id={`provider-response-timeout-${provider.providerId}`}
        data-testid="model-provider-response-timeout-input"
        inputMode="decimal"
        size="lg"
        className="h-9 max-w-40"
        value={value}
        placeholder={formatTimeoutMinutes(defaultMs)}
        readOnly={readOnly}
        disabled={saving}
        onChange={(event) => setValue(event.target.value)}
        onBlur={() => void commit()}
        onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
          if (event.key === "Enter") void commit();
        }}
      />
      <p className="mt-1 text-ui-caption text-foreground-subtle">
        How long to wait for the first token, and between tokens, before the request is treated as
        stalled. Empty uses the default: {formatTimeoutMinutes(defaultMs)} minutes
        {local ? " for a provider on this Mac or your network" : ""}.
      </p>
      {error ? <p className="mt-1 text-ui-caption text-destructive">{error}</p> : null}
    </div>
  );
}

function CustomHeadersField({
  provider,
  readOnly,
  onSave,
}: {
  provider: ProviderSettingsFormProvider;
  readOnly?: boolean;
  onSave: (patch: ProviderApiPatch) => Promise<void>;
}) {
  const savedNames = provider.config.api?.headerNames ?? [];
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const run = useCallback(
    async (patch: ProviderApiPatch) => {
      setSaving(true);
      setError(null);
      try {
        await onSave(patch);
        setEditing(false);
        setText("");
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "The headers were not saved.");
      } finally {
        setSaving(false);
      }
    },
    [onSave],
  );

  return (
    <div>
      <div className="mb-1 block text-ui-base text-foreground-subtle">Custom request headers</div>
      {savedNames.length > 0 ? (
        <p
          className="text-ui-caption text-foreground-subtle"
          data-testid="model-provider-header-names"
        >
          Saved securely: {savedNames.join(", ")}
        </p>
      ) : (
        <p className="text-ui-caption text-foreground-subtle">
          None. Use headers for gateways or proxies that need extra authentication.
        </p>
      )}
      {editing ? (
        <div className="mt-2 space-y-2">
          <Textarea
            {...TECHNICAL_INPUT_ATTRIBUTES}
            data-testid="model-provider-headers-input"
            aria-label="Custom request headers"
            className="min-h-20 font-mono text-ui-base"
            placeholder={"X-Gateway-Token: value\nX-Org-Id: value"}
            value={text}
            disabled={saving}
            onChange={(event) => setText(event.target.value)}
          />
          <p className="text-ui-caption text-foreground-subtle">
            One header per line. Saving replaces all saved headers; values are stored with the API
            key in the credential store and are not shown again.
          </p>
          <div className="flex gap-2">
            <Button
              type="button"
              size="sm"
              disabled={saving}
              onClick={() => {
                const parsed = parseCustomHeaders(text);
                if (!parsed.ok) {
                  setError(parsed.error);
                  return;
                }
                void run({ headers: parsed.headers });
              }}
            >
              Save headers
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={saving}
              onClick={() => {
                setEditing(false);
                setText("");
                setError(null);
              }}
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : readOnly ? null : (
        <div className="mt-1 flex gap-2">
          <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(true)}>
            {savedNames.length > 0 ? "Replace headers" : "Add headers"}
          </Button>
          {savedNames.length > 0 ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={saving}
              onClick={() => void run({ headers: null })}
            >
              Remove headers
            </Button>
          ) : null}
        </div>
      )}
      {error ? <p className="mt-1 text-ui-caption text-destructive">{error}</p> : null}
    </div>
  );
}

/** Advanced provider settings: streaming stall timeout, parallel requests and secret request headers. */
export function ProviderAdvancedSection({
  provider,
  readOnly,
  headersEditable,
  onSaveApiPatch,
}: {
  provider: ProviderSettingsFormProvider;
  readOnly?: boolean;
  headersEditable: boolean;
  onSaveApiPatch: (patch: ProviderApiPatch) => Promise<void>;
}) {
  return (
    <details
      className="group border-t border-border pt-3"
      data-testid="model-provider-advanced"
    >
      <summary className="flex cursor-pointer list-none items-center gap-1.5 text-ui-base font-medium text-foreground-subtle hover:text-foreground [&::-webkit-details-marker]:hidden">
        <ChevronRight className="size-3.5 shrink-0 transition-transform group-open:rotate-90" aria-hidden="true" />
        <span>Advanced</span>
      </summary>
      <div className="mt-3 space-y-4">
        {provider.templateId === "apple-foundation-models" || provider.providerId === "apple-foundation-models" ? (
          <AppleFoundationModelsOptions />
        ) : null}
        <ResponseTimeoutField provider={provider} readOnly={readOnly} onSave={onSaveApiPatch} />
        <ParallelRequestsField provider={provider} readOnly={readOnly} onSave={onSaveApiPatch} />
        <ProviderRequestOptionsField provider={provider} readOnly={readOnly} onSave={onSaveApiPatch} />
        {provider.config.api?.type === "anthropic-messages" ? (
          <ProviderClientCertificateField provider={provider} readOnly={readOnly} onSave={onSaveApiPatch} />
        ) : null}
        {headersEditable ? (
          <CustomHeadersField provider={provider} readOnly={readOnly} onSave={onSaveApiPatch} />
        ) : null}
      </div>
    </details>
  );
}

export function AppleFoundationModelsOptions() {
  return (
    <dl className="space-y-3 text-ui-sm text-foreground-subtle">
      <div>
        <dt className="font-medium text-foreground">Content tagging</dt>
        <dd>Use Discover models to find the separate on-device content-tagging model.</dd>
      </div>
      <div>
        <dt className="font-medium text-foreground">On-device variant and prewarm</dt>
        <dd>The local helper reports Apple’s variant name and exposes prewarm to authenticated callers.</dd>
      </div>
      <div>
        <dt className="font-medium text-foreground">Guardrails and feedback</dt>
        <dd>
          Apple’s default guardrails apply unless permissive content transformations were explicitly enabled
          at helper launch. Feedback attachments require a separate launch opt-in and may contain
          conversation data. The helper returns the attachment locally.
        </dd>
      </div>
    </dl>
  );
}
