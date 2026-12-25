// Settings → Command sandbox → Sandbox certificate authority (specs/command-sandbox.md;
// ledger row 2710). Installing trust changes only the user's own login keychain; the certificate
// and key stay on this Mac. Domain filtering does not require trust: the local proxy can tunnel
// HTTPS without decrypting it.
import type { SandboxCertificateAuthorityStatus } from "@orvlet/shared/sandbox-ca";
import { Button } from "@/components/ui/button.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import {
  useSandboxCertificateAuthority,
  type SandboxCertificateAuthorityState,
} from "@/hooks/useSandboxCertificateAuthority.js";

function stateText(status: SandboxCertificateAuthorityStatus): string {
  switch (status.state) {
    case "unsupported":
      return status.message ?? "Certificate trust is managed on macOS only.";
    case "absent":
      return "No sandbox certificate authority exists yet. Install trust to create one.";
    case "present":
      return "The certificate authority exists but is not trusted in your keychain. Installing it improves compatibility with tools that rely on the operating system trust store.";
    case "trusted":
      return "The certificate authority is trusted in your keychain.";
    case "error":
      return status.message ?? "The certificate authority could not be read.";
  }
}

function CertificateFacts({ status }: { status: SandboxCertificateAuthorityStatus }) {
  return (
    <dl className="grid gap-1 text-ui-sm text-foreground-subtle" data-testid="settings-sandbox-ca-facts">
      {status.certificatePath ? (
        <div className="grid grid-cols-[9rem_1fr] gap-2">
          <dt>Certificate</dt>
          <dd className="min-w-0 truncate font-mono text-ui-xs" title={status.certificatePath}>
            {status.certificatePath}
          </dd>
        </div>
      ) : null}
      {status.fingerprintSha256 ? (
        <div className="grid grid-cols-[9rem_1fr] gap-2">
          <dt>SHA-256</dt>
          <dd className="min-w-0 break-all font-mono text-ui-xs" data-testid="settings-sandbox-ca-fingerprint">
            {status.fingerprintSha256}
          </dd>
        </div>
      ) : null}
      {status.notAfter ? (
        <div className="grid grid-cols-[9rem_1fr] gap-2">
          <dt>Expires</dt>
          <dd>{status.notAfter}</dd>
        </div>
      ) : null}
      {status.keychain ? (
        <div className="grid grid-cols-[9rem_1fr] gap-2">
          <dt>Keychain</dt>
          <dd className="min-w-0 truncate font-mono text-ui-xs" title={status.keychain}>
            {status.keychain}
          </dd>
        </div>
      ) : null}
    </dl>
  );
}

function InstallRows({ ca }: { ca: SandboxCertificateAuthorityState }) {
  const status = ca.status;
  if (!status) return null;
  const canInstall = !status.trusted && status.supported;
  return (
    <>
      <CertificateFacts status={status} />
      <SettingsRow
        label="Sandbox trusted CA"
        description={
          status.trusted
            ? "Trusted. Rotating creates a new certificate and keeps trust; removing trust keeps the certificate and key."
            : "Optional. Domain filtering alone does not need the CA because the proxy tunnels HTTPS without decrypting it; trust only helps tools that use the operating system certificate store."
        }
        controlLayout="wide"
        control={
          <div className="flex flex-wrap gap-2">
            {canInstall ? (
              <Button
                size="sm"
                variant="outline"
                disabled={ca.busy}
                data-testid="settings-sandbox-ca-install"
                onClick={() => void ca.install()}
              >
                Install trust…
              </Button>
            ) : null}
            {status.supported ? (
              <Button
                size="sm"
                variant="outline"
                disabled={ca.busy}
                data-testid="settings-sandbox-ca-rotate"
                onClick={() => void ca.rotate()}
              >
                Rotate…
              </Button>
            ) : null}
            {status.trusted ? (
              <Button
                size="sm"
                variant="outline"
                disabled={ca.busy}
                data-testid="settings-sandbox-ca-remove"
                onClick={() => void ca.remove()}
              >
                Remove trust
              </Button>
            ) : null}
          </div>
        }
      />
      {ca.error ? (
        <p className="text-ui-sm text-destructive" role="status" data-testid="settings-sandbox-ca-error">
          {ca.error}
        </p>
      ) : null}
    </>
  );
}

export function SandboxCertificateAuthorityRows({
  workspacePath,
  workspaceIdentity,
}: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
}) {
  const ca = useSandboxCertificateAuthority({ workspacePath, workspaceIdentity });
  if (ca.unavailable) {
    return (
      <SettingsSubsection
        title="Sandbox certificate authority"
        description="This host does not offer sandbox certificate trust."
      >
        <p className="text-ui-sm text-foreground-subtle" data-testid="settings-sandbox-ca-unavailable">
          Update the host that runs the agent to manage certificate trust here.
        </p>
      </SettingsSubsection>
    );
  }
  return (
    <SettingsSubsection
      title="Sandbox certificate authority"
      description="A local certificate authority for the sandbox. Installing its public certificate in your keychain is optional; the proxy can check destinations and tunnel HTTPS without decrypting it."
    >
      {ca.loading && !ca.status ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="settings-sandbox-ca-loading">
          Reading the certificate authority…
        </p>
      ) : null}
      {ca.status ? (
        <p className="text-ui-sm text-foreground-subtle" role="status" data-testid="settings-sandbox-ca-state">
          {stateText(ca.status)}
        </p>
      ) : null}
      <InstallRows ca={ca} />
    </SettingsSubsection>
  );
}
