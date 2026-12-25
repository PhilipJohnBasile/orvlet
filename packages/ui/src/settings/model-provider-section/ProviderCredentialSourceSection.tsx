/**
 * The provider card's Authentication group (specs/cloud-provider-credentials.md): an API key helper
 * command, AWS credentials or Google Application Default Credentials instead of a saved key. The
 * card never suggests a region, project, profile or model; everything is typed by the user.
 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  bedrockRegionFromBaseUrl,
  bedrockRuntimeBaseUrl,
  PROVIDER_KEY_HELPER_DEFAULT_TIMEOUT_MS,
  PROVIDER_KEY_HELPER_DEFAULT_TTL_SECONDS,
  vertexBaseUrl,
  vertexProjectAndRegion,
} from "@orvlet/provider";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { TECHNICAL_INPUT_ATTRIBUTES } from "@/lib/technicalInputAttributes.js";
import type { ProviderSettingsFormProvider } from "@/lib/providerSettingsFormTypes.js";
import type { ProviderAccessPatch } from "./ProviderKeyPoolSection.js";
import type { ProviderApiPatch } from "./ProviderAdvancedSection.js";
import {
  availableSourceChoices,
  draftFromSource,
  joinStoredAwsKeys,
  sourceFromDraft,
  type AwsKeysChoice,
  type CredentialSourceDraft,
  type SourceChoice,
} from "./providerCredentialSourceDraft.js";

const SOURCE_LABELS: Readonly<Record<SourceChoice, string>> = {
  "api-key": "API key",
  command: "API key helper command",
  aws: "AWS credentials (SigV4)",
  "google-adc": "Google Application Default Credentials",
};

const AWS_KEY_LABELS: Readonly<Record<AwsKeysChoice, string>> = {
  profile: "Profile in ~/.aws",
  environment: "Environment variables",
  stored: "Keys stored in Orvlet",
};

function Field({ label, htmlFor, children, help }: { label: string; htmlFor: string; children: ReactNode; help?: string }) {
  return (
    <div>
      <label htmlFor={htmlFor} className="mb-1 block text-ui-base font-medium text-foreground">
        {label}
      </label>
      {children}
      {help ? <p className="mt-1 text-ui-sm text-foreground-subtle">{help}</p> : null}
    </div>
  );
}

function TextField({
  id,
  value,
  onChange,
  readOnly,
  className = "h-9 max-w-60",
  placeholder,
  type,
  ariaLabel,
}: {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  readOnly?: boolean;
  className?: string;
  placeholder?: string;
  type?: "password";
  ariaLabel?: string;
}) {
  return (
    <Input
      {...TECHNICAL_INPUT_ATTRIBUTES}
      {...(id ? { id } : {})}
      {...(type ? { type } : {})}
      {...(ariaLabel ? { "aria-label": ariaLabel } : {})}
      size="lg"
      className={className}
      value={value}
      placeholder={placeholder}
      readOnly={readOnly}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

function StoredAwsKeysForm({ hasKeys, onSave }: { hasKeys: boolean; onSave: (value: string) => Promise<void> }) {
  const [accessKeyId, setAccessKeyId] = useState("");
  const [secretAccessKey, setSecretAccessKey] = useState("");
  const [sessionToken, setSessionToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setError(null);
    if (!accessKeyId.trim() || !secretAccessKey.trim()) {
      setError("Enter the access key ID and the secret access key.");
      return;
    }
    if ([accessKeyId, secretAccessKey, sessionToken].some((value) => value.includes(":"))) {
      setError("AWS keys do not contain a colon; check what was pasted.");
      return;
    }
    try {
      await onSave(joinStoredAwsKeys(accessKeyId, secretAccessKey, sessionToken));
      setAccessKeyId("");
      setSecretAccessKey("");
      setSessionToken("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The keys were not saved.");
    }
  };
  return (
    <div className="space-y-2">
      <p className="text-ui-sm text-foreground-subtle">
        {hasKeys ? "Keys are saved in the credential store." : "No keys are saved yet."}
      </p>
      <TextField className="h-9" ariaLabel="AWS access key ID" placeholder="Access key ID" value={accessKeyId} onChange={setAccessKeyId} />
      <TextField className="h-9" ariaLabel="AWS secret access key" placeholder="Secret access key" type="password" value={secretAccessKey} onChange={setSecretAccessKey} />
      <TextField className="h-9" ariaLabel="AWS session token (optional)" placeholder="Session token (optional)" type="password" value={sessionToken} onChange={setSessionToken} />
      <Button type="button" size="sm" variant="ghost" onClick={() => void save()}>
        Save keys
      </Button>
      {error ? <p className="text-ui-sm text-destructive">{error}</p> : null}
    </div>
  );
}

export function ProviderCredentialSourceSection({
  provider,
  readOnly,
  onSaveAccessPatch,
  onSaveApiPatch,
  apiKeySlot,
}: {
  provider: ProviderSettingsFormProvider;
  readOnly?: boolean;
  onSaveAccessPatch: (patch: ProviderAccessPatch) => Promise<void>;
  onSaveApiPatch: (patch: ProviderApiPatch) => Promise<void>;
  apiKeySlot?: ReactNode;
}) {
  const saved = provider.config.access?.credentialSource ?? null;
  const apiType = provider.config.api?.type ?? "anthropic-messages";
  const baseUrl = provider.config.api?.baseUrl ?? "";
  const choices = availableSourceChoices(apiType, Boolean(provider.config.access?.keyPool));
  const idPrefix = `provider-auth-${provider.providerId}`;
  const signature = JSON.stringify(saved);
  const [draft, setDraft] = useState<CredentialSourceDraft>(() => draftFromSource(saved));
  const vertex = vertexProjectAndRegion(baseUrl);
  const [project, setProject] = useState(vertex?.project ?? "");
  const [vertexRegion, setVertexRegion] = useState(vertex?.region ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The saved source is the draft's starting point whenever it changes.
  useEffect(() => {
    setDraft(draftFromSource(JSON.parse(signature) as typeof saved));
    setError(null);
  }, [signature]);

  const update = (patch: Partial<CredentialSourceDraft>) => setDraft((current) => ({ ...current, ...patch }));
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The authentication settings were not saved.");
    } finally {
      setBusy(false);
    }
  };
  const saveSource = () =>
    void run(async () => {
      const source = sourceFromDraft(draft);
      if (typeof source === "string") throw new Error(source);
      await onSaveAccessPatch({ credentialSource: source });
    });

  const regionalUrl = draft.choice === "aws" ? bedrockRuntimeBaseUrl(draft.region) : undefined;
  const offerRegionalUrl =
    regionalUrl !== undefined &&
    regionalUrl !== baseUrl &&
    (!baseUrl || bedrockRegionFromBaseUrl(baseUrl) !== undefined);
  const vertexUrl = draft.choice === "google-adc" ? vertexBaseUrl(project, vertexRegion, apiType) : undefined;
  const useBaseUrl = (url: string) => (
    <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void run(() => onSaveApiPatch({ baseUrl: url }))}>
      Use {url} as the base URL
    </Button>
  );

  const isDirty = useMemo(() => {
    const candidate = sourceFromDraft(draft);
    if (typeof candidate === "string") return true;
    return JSON.stringify(candidate ?? null) !== signature;
  }, [draft, signature]);

  if (readOnly && !saved) return null;
  const authSelect = (
    <Field label="Authentication" htmlFor={`${idPrefix}-source`}>
      <Select value={draft.choice} onValueChange={(value) => update({ choice: value as SourceChoice })} disabled={readOnly || busy}>
        <SelectTrigger id={`${idPrefix}-source`} size="default" className="w-full justify-between" data-testid="model-provider-auth-source">
          <SelectValue />
        </SelectTrigger>
        <SelectContent align="start">
          {choices.map((item) => (
            <SelectItem key={item} value={item}>
              {SOURCE_LABELS[item]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );

  return (
    <div className="space-y-3" data-testid="model-provider-authentication">
      {draft.choice === "api-key" && apiKeySlot ? (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="min-w-0">{authSelect}</div>
          <div className="min-w-0">{apiKeySlot}</div>
        </div>
      ) : (
        <div className="max-w-xs">{authSelect}</div>
      )}

      {draft.choice === "command" ? (
        <>
          <Field
            label="Helper command (one argument per line)"
            htmlFor={`${idPrefix}-command`}
            help="Runs without a shell. Its output is used as the API key and is never shown or logged. A helper that needs a pipeline should be a script."
          >
            <Textarea
              {...TECHNICAL_INPUT_ATTRIBUTES}
              id={`${idPrefix}-command`}
              className="min-h-16 font-mono text-ui-base"
              value={draft.commandText}
              readOnly={readOnly}
              onChange={(event) => update({ commandText: event.target.value })}
            />
          </Field>
          <div className="flex gap-3">
            <Field label="Cache (seconds)" htmlFor={`${idPrefix}-ttl`}>
              <TextField id={`${idPrefix}-ttl`} className="h-8 max-w-32" placeholder={String(PROVIDER_KEY_HELPER_DEFAULT_TTL_SECONDS)} value={draft.ttl} readOnly={readOnly} onChange={(ttl) => update({ ttl })} />
            </Field>
            <Field label="Timeout (seconds)" htmlFor={`${idPrefix}-timeout`}>
              <TextField id={`${idPrefix}-timeout`} className="h-8 max-w-32" placeholder={String(PROVIDER_KEY_HELPER_DEFAULT_TIMEOUT_MS / 1_000)} value={draft.timeoutSeconds} readOnly={readOnly} onChange={(timeoutSeconds) => update({ timeoutSeconds })} />
            </Field>
          </div>
        </>
      ) : null}

      {draft.choice === "aws" ? (
        <>
          <Field label="Region" htmlFor={`${idPrefix}-region`} help="Requests are signed for this region.">
            <TextField id={`${idPrefix}-region`} value={draft.region} readOnly={readOnly} onChange={(region) => update({ region })} />
          </Field>
          <Field label="Credentials" htmlFor={`${idPrefix}-aws-keys`}>
            <Select value={draft.awsKeys} onValueChange={(value) => update({ awsKeys: value as AwsKeysChoice })} disabled={readOnly || busy}>
              <SelectTrigger id={`${idPrefix}-aws-keys`} size="default" className="w-full max-w-xs justify-between">
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="start">
                {(Object.keys(AWS_KEY_LABELS) as AwsKeysChoice[]).map((key) => (
                  <SelectItem key={key} value={key}>
                    {AWS_KEY_LABELS[key]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          {draft.awsKeys === "profile" ? (
            <Field
              label="Profile name"
              htmlFor={`${idPrefix}-profile`}
              help="Access keys, SSO (after aws sso login) or credential_process of this profile. Empty uses the default profile."
            >
              <TextField id={`${idPrefix}-profile`} placeholder="default" value={draft.profile} readOnly={readOnly} onChange={(profile) => update({ profile })} />
            </Field>
          ) : null}
          {draft.awsKeys === "environment" ? (
            <p className="text-ui-sm text-foreground-subtle">
              Uses AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and AWS_SESSION_TOKEN of Orvlet&apos;s environment. An app
              started from the Dock usually has none of these.
            </p>
          ) : null}
          {offerRegionalUrl && regionalUrl && !readOnly ? useBaseUrl(regionalUrl) : null}
        </>
      ) : null}

      {draft.choice === "google-adc" ? (
        <>
          <Field
            label="Credentials file (optional)"
            htmlFor={`${idPrefix}-adc-file`}
            help="A service account key file. Empty uses GOOGLE_APPLICATION_CREDENTIALS, then the file gcloud auth application-default login writes."
          >
            <TextField id={`${idPrefix}-adc-file`} className="h-8" value={draft.credentialsFile} readOnly={readOnly} onChange={(credentialsFile) => update({ credentialsFile })} />
          </Field>
          <div className="flex gap-3">
            <Field label="Project" htmlFor={`${idPrefix}-project`}>
              <TextField id={`${idPrefix}-project`} value={project} readOnly={readOnly} onChange={setProject} />
            </Field>
            <Field label="Region" htmlFor={`${idPrefix}-vertex-region`}>
              <TextField id={`${idPrefix}-vertex-region`} className="h-8 max-w-48" value={vertexRegion} readOnly={readOnly} onChange={setVertexRegion} />
            </Field>
          </div>
          {vertexUrl && vertexUrl !== baseUrl && !readOnly ? useBaseUrl(vertexUrl) : null}
        </>
      ) : null}

      {!readOnly ? (
        <Button type="button" size="sm" variant="outline" className="self-start" disabled={busy || !isDirty} onClick={saveSource} data-testid="model-provider-auth-save">
          Save authentication
        </Button>
      ) : null}

      {saved?.type === "aws" && saved.keys === "stored" && !readOnly ? (
        <StoredAwsKeysForm
          hasKeys={provider.config.access?.hasApiKey === true}
          onSave={(apiKey) => onSaveAccessPatch({ apiKey })}
        />
      ) : null}
      {error ? <p className="text-ui-sm text-destructive">{error}</p> : null}
    </div>
  );
}
