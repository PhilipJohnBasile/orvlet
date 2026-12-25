/**
 * Mutual TLS client certificate of an Anthropic-compatible provider (specs/provider-mtls.md): two file
 * paths, saved together. Only the paths are stored; the files are read when a request connects.
 */
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { TECHNICAL_INPUT_ATTRIBUTES } from "@/lib/technicalInputAttributes.js";
import type { ProviderSettingsFormProvider } from "@/lib/providerSettingsFormTypes.js";

export const CLIENT_CERTIFICATE_PAIR_ERROR = "Client certificate and client key must be set together.";

/** Both or neither; empty clears both. */
export function parseClientCertificatePair(
  cert: string,
  key: string,
): { ok: true; cert: string | null; key: string | null } | { ok: false; error: string } {
  const certFile = cert.trim();
  const keyFile = key.trim();
  if (!certFile && !keyFile) return { ok: true, cert: null, key: null };
  if (!certFile || !keyFile) return { ok: false, error: CLIENT_CERTIFICATE_PAIR_ERROR };
  return { ok: true, cert: certFile, key: keyFile };
}

export function ProviderClientCertificateField({
  provider,
  readOnly,
  onSave,
}: {
  provider: ProviderSettingsFormProvider;
  readOnly?: boolean;
  onSave: (patch: { clientCertFile: string | null; clientKeyFile: string | null }) => Promise<void>;
}) {
  const savedCert = provider.config.api?.clientCertFile ?? "";
  const savedKey = provider.config.api?.clientKeyFile ?? "";
  const [cert, setCert] = useState(savedCert);
  const [key, setKey] = useState(savedKey);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => setCert(savedCert), [savedCert]);
  useEffect(() => setKey(savedKey), [savedKey]);

  const save = async () => {
    const parsed = parseClientCertificatePair(cert, key);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    setError(null);
    setSaving(true);
    try {
      await onSave({ clientCertFile: parsed.cert, clientKeyFile: parsed.key });
    } catch {
      setError("The client certificate settings were not saved.");
    } finally {
      setSaving(false);
    }
  };

  const dirty = cert.trim() !== savedCert || key.trim() !== savedKey;
  return (
    <div data-testid="model-provider-client-certificate">
      <p className="mb-1 text-ui-base text-foreground-subtle">Mutual TLS client certificate</p>
      <div className="space-y-2">
        <Input
          {...TECHNICAL_INPUT_ATTRIBUTES}
          aria-label="Client certificate file"
          data-testid="model-provider-client-cert-input"
          size="lg"
          className="h-9"
          value={cert}
          placeholder="Client certificate file (PEM)"
          readOnly={readOnly}
          disabled={saving}
          onChange={(event) => setCert(event.target.value)}
        />
        <Input
          {...TECHNICAL_INPUT_ATTRIBUTES}
          aria-label="Client key file"
          data-testid="model-provider-client-key-input"
          size="lg"
          className="h-9"
          value={key}
          placeholder="Client key file (PEM)"
          readOnly={readOnly}
          disabled={saving}
          onChange={(event) => setKey(event.target.value)}
        />
        {!readOnly ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={saving || !dirty}
            data-testid="model-provider-client-cert-save"
            onClick={() => void save()}
          >
            Save certificate files
          </Button>
        ) : null}
      </div>
      <p className="mt-1 text-ui-caption text-foreground-subtle">
        Set both to present a client certificate to this endpoint only. The files are read when a request connects;
        only their locations are saved.
      </p>
      {error ? <p className="mt-1 text-ui-caption text-destructive">{error}</p> : null}
    </div>
  );
}
