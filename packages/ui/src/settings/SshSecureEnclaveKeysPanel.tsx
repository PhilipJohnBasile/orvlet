// Settings → Privacy & network → Touch ID for SSH keys → Secure Enclave keys
// (specs/ssh-agent-secure-enclave-v153-row-1155.md). Creates P-256 keys inside the Secure Enclave,
// shows their public key lines and the agent's IdentityAgent line. Orvlet never edits ~/.ssh.
import { sshSecureEnclaveConfigLines } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useSshSecureEnclaveKeys } from "@/hooks/useSshSecureEnclaveKeys.js";

export const SSH_SECURE_ENCLAVE_TITLE = "Secure Enclave keys";
export const SSH_SECURE_ENCLAVE_DESCRIPTION =
  "Create SSH keys inside this Mac's Secure Enclave. The private key never leaves it, and every signature needs Touch ID (no password fallback). Copy a key's public line into the server's authorized_keys. Only clients pointed at the agent below, and Remote Files servers set to forward these keys, can use them.";
export const SSH_SECURE_ENCLAVE_CREATE = "Create Secure Enclave key";

async function copy(text: string, what: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${what} copied.`);
  } catch {
    toast(`${what} could not be copied.`, { variant: "warning" });
  }
}

export function SshSecureEnclaveKeysPanel() {
  const { available, result, creating, createError, create } = useSshSecureEnclaveKeys();
  if (!available) return null;
  const keys = result && "keys" in result ? result.keys : [];
  const running = result?.running === true;
  const home = result?.socketPath.match(/^\/Users\/[^/]+/u)?.[0];
  const notice = result ? (result.ok ? result.notice : result.error) : undefined;
  return (
    <div className="flex flex-col gap-2 border-t border-border px-4 py-3" data-testid="settings-ssh-secure-enclave">
      <p className="text-ui-base font-medium text-foreground">{SSH_SECURE_ENCLAVE_TITLE}</p>
      <p className="text-ui-sm text-foreground-subtle">{SSH_SECURE_ENCLAVE_DESCRIPTION}</p>
      {notice ? (
        <p className="text-ui-sm text-foreground" data-testid="settings-ssh-secure-enclave-notice">
          {notice}
        </p>
      ) : null}
      <div>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          data-testid="settings-ssh-secure-enclave-create"
          disabled={!result || !running || !result.canCreate || creating}
          onClick={() => void create()}
        >
          {creating ? "Creating…" : SSH_SECURE_ENCLAVE_CREATE}
        </Button>
      </div>
      {createError ? (
        <p className="text-ui-sm text-foreground" role="alert">
          {createError}
        </p>
      ) : null}
      {running && keys.length === 0 ? <p className="text-ui-sm text-foreground-subtle">No Secure Enclave keys yet.</p> : null}
      {keys.map((key) => (
        <div key={key.id} className="flex flex-col gap-1" data-testid="settings-ssh-secure-enclave-key">
          <span className="text-ui-sm text-foreground">{key.comment}</span>
          <span className="break-all font-mono text-ui-sm text-foreground-subtle">ecdsa-sha2-nistp256 {key.fingerprint}</span>
          <pre
            className="whitespace-pre-wrap break-all rounded-md bg-surface px-2 py-1 font-mono text-ui-sm text-foreground"
            data-testid="settings-ssh-secure-enclave-public-key"
          >
            {key.publicKey}
          </pre>
          <div>
            <Button type="button" size="sm" variant="ghost" onClick={() => void copy(key.publicKey, "Public key")}>
              Copy public key
            </Button>
          </div>
        </div>
      ))}
      {running && result ? (
        <>
          <p className="text-ui-sm text-foreground-subtle">
            Add to ~/.ssh/config for each server that should use these keys (Orvlet does not edit it), or run one command with
            SSH_AUTH_SOCK={result.socketPath}:
          </p>
          <pre
            className="whitespace-pre-wrap break-all rounded-md bg-surface px-2 py-1 font-mono text-ui-sm text-foreground"
            data-testid="settings-ssh-secure-enclave-config"
          >
            {sshSecureEnclaveConfigLines(result.socketPath, home)}
          </pre>
        </>
      ) : null}
    </div>
  );
}
