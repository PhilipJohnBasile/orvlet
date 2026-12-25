// Settings → Privacy & data → Source control accounts (specs/source-control-forges.md, row 3036).
// One row per host: the detected method and account, a saved-token field, the environment-token choice, a CLI
// account pick and an off switch. The renderer never receives a token; it only learns whether one is saved.
import { useCallback, useEffect, useState } from "react";
import type { ForgeHostStatus, ForgeKind } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { logger } from "@/logger.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

const KIND_LABELS: Record<ForgeKind, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  forgejo: "Forgejo",
  gitea: "Gitea",
  bitbucket: "Bitbucket",
  "azure-devops": "Azure DevOps",
  gitcafe: "GitCafe",
  "tanstack-source": "TanStack Source",
  "cursor-origin": "Cursor Origin",
};

const SELECTABLE_KINDS: ForgeKind[] = [
  "gitlab",
  "forgejo",
  "gitea",
  "bitbucket",
  "azure-devops",
  "gitcafe",
  "tanstack-source",
  "cursor-origin",
];

const METHOD_LABELS: Record<ForgeHostStatus["method"], string> = {
  "saved-token": "Saved token",
  "env-token": "Environment token",
  cli: "Command-line login",
  none: "Not connected",
  off: "Turned off",
};

function hostId(status: Pick<ForgeHostStatus, "kind" | "host">): string {
  return `${status.kind}:${status.host}`;
}

function HostRow({ status, onChanged }: { status: ForgeHostStatus; onChanged: () => void }) {
  const { gitService } = useServices();
  const [token, setToken] = useState("");
  const [email, setEmail] = useState("");
  const [pending, setPending] = useState(false);
  const id = hostId(status);
  const needsEmail = status.kind === "bitbucket";

  const run = async (work: () => Promise<{ ok: boolean; error?: { message: string } }>, done?: string) => {
    setPending(true);
    try {
      const result = await work();
      if (!result.ok) toast(result.error?.message ?? "That did not work.");
      else if (done) toast(done);
      onChanged();
    } catch (error) {
      logger.warn("Source control host action failed", { error: getErrorMessage(error) });
      toast(getErrorMessage(error));
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="border-t border-border first:border-t-0" data-testid="source-control-host" data-host-id={id}>
      <SettingsRow
        label={`${KIND_LABELS[status.kind]} · ${status.host}`}
        description={status.detail}
        controlLayout="stacked"
        control={
          <div className="flex flex-wrap items-center gap-2 text-ui-sm" data-testid="source-control-method" data-method={status.method}>
            <span className="rounded-md border border-border px-2 py-0.5 font-medium">{METHOD_LABELS[status.method]}</span>
            {status.account ? <span data-testid="source-control-account">Account: {status.account}</span> : null}
            {status.cli && status.method === "cli" ? <span className="text-foreground-subtle">via {status.cli}</span> : null}
          </div>
        }
      />
      <SwitchRow
        label="Use this host"
        description="Turn off to stop every call to this host. The saved token and CLI login stay untouched."
        checked={status.enabled}
        disabled={pending}
        testId={`source-control-enabled-${id}`}
        onChange={(checked) => run(() => gitService.forgeUpdateHost({ kind: status.kind, host: status.host, enabled: checked }))}
      />
      {status.envVar && status.kind !== "gitcafe" ? (
        <SwitchRow
          label={`Use ${status.envVar} from the environment`}
          description="Off by default. When on, the variable is used before the command-line login and after a saved token."
          checked={status.envTokenAllowed}
          disabled={pending || !status.enabled}
          testId={`source-control-env-${id}`}
          onChange={(checked) => run(() => gitService.forgeUpdateHost({ kind: status.kind, host: status.host, allowEnvToken: checked }))}
        />
      ) : null}
      {status.accounts.length > 1 ? (
        <SettingsRow
          label="Command-line account"
          description={`${status.cli ?? "The CLI"} is signed in to several accounts for this host. Orvlet uses the one you pick and never switches your CLI.`}
          control={
            <Select
              value={status.account ?? status.accounts[0]}
              onValueChange={(value) => void run(() => gitService.forgeUpdateHost({ kind: status.kind, host: status.host, account: value }))}
              disabled={pending || !status.enabled}
            >
              <SelectTrigger className="w-52" data-testid={`source-control-account-select-${id}`} aria-label="Command-line account">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {status.accounts.map((account) => (
                  <SelectItem key={account} value={account}>{account}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
      ) : null}
      <SettingsRow
        label={status.tokenSaved ? "Replace the saved token" : "Paste a token"}
        description={
          status.tokenSaved
            ? "A token is saved for this host. It cannot be shown again."
            : needsEmail
              ? "An access token, or your Atlassian email with an API token. The token is kept in this computer's secure storage."
              : "Kept in this computer's secure storage and used only for this host."
        }
        controlLayout="wide"
        control={
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (!token.trim()) return;
              void run(async () => {
                const result = await gitService.forgeSaveToken({
                  kind: status.kind, host: status.host, token, ...(needsEmail && email.trim() ? { email: email.trim() } : {}),
                });
                setToken("");
                return result;
              }, `Saved a token for ${status.host}.`);
            }}
          >
            {needsEmail ? (
              <Input
                type="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="Atlassian email (optional)"
                aria-label="Atlassian email" className="w-52" data-testid={`source-control-email-${id}`} autoComplete="off"
              />
            ) : null}
            <Input
              type="password" value={token} onChange={(event) => setToken(event.target.value)} placeholder="Token"
              aria-label={`${KIND_LABELS[status.kind]} token for ${status.host}`} className="w-52" autoComplete="off"
              data-testid={`source-control-token-${id}`}
            />
            <Button type="submit" size="sm" disabled={pending || !token.trim()} data-testid={`source-control-save-${id}`}>Save</Button>
            {status.tokenSaved ? (
              <Button
                type="button" size="sm" variant="outline" disabled={pending} data-testid={`source-control-remove-${id}`}
                onClick={() => void run(() => gitService.forgeClearToken({ kind: status.kind, host: status.host }), `Removed the token for ${status.host}.`)}
              >
                Remove
              </Button>
            ) : null}
          </form>
        }
      />
    </div>
  );
}

export function SourceControlAccountsSection() {
  const { gitService } = useServices();
  const [hosts, setHosts] = useState<ForgeHostStatus[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [newHost, setNewHost] = useState("");
  const [newKind, setNewKind] = useState<ForgeKind>("forgejo");

  const refresh = useCallback(async () => {
    try {
      const result = await gitService.forgeListHosts();
      if (result.ok) {
        setHosts(result.value);
        setError(null);
      } else {
        setError(result.error.message);
      }
    } catch (caught) {
      setError(getErrorMessage(caught));
    }
  }, [gitService]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const addHost = async () => {
    const typed = newHost.trim();
    const host = typed.replace(/^https?:\/\//u, "").replace(/\/+$/u, "");
    if (!host) return;
    try {
      const result = await gitService.forgeSetHostKind({ host, kind: newKind, ...(typed.startsWith("http://") ? { scheme: "http" as const } : {}) });
      if (!result.ok) toast(result.error.message);
      setNewHost("");
      await refresh();
    } catch (caught) {
      toast(getErrorMessage(caught));
    }
  };

  return (
    <SettingsSubsection
      title="Source control accounts"
      description="How Orvlet signs in to each code host. Order: a token you saved, an environment token you enabled, then the host's command-line login. Orvlet never reads your CLI's token file."
    >
      <div data-testid="source-control-accounts">
        {error ? <p className="px-4 py-3 text-ui-sm text-destructive">{error}</p> : null}
        {hosts === null && !error ? <p className="px-4 py-3 text-ui-sm text-foreground-subtle">Looking for accounts…</p> : null}
        {hosts?.map((status) => <HostRow key={hostId(status)} status={status} onChanged={() => void refresh()} />)}
        <SettingsRow
          label="Add a self-hosted server"
          description="Type the server's address (add :port if it has one) and say which kind of server it is."
          controlLayout="wide"
          control={
            <div className="flex flex-wrap items-center gap-2">
              <Input
                value={newHost} onChange={(event) => setNewHost(event.target.value)} placeholder="git.example.com" className="w-52"
                aria-label="Server address" data-testid="source-control-new-host"
              />
              <Select value={newKind} onValueChange={(value) => setNewKind(value as ForgeKind)}>
                <SelectTrigger className="w-40" aria-label="Kind of server" data-testid="source-control-new-kind">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {SELECTABLE_KINDS.map((kind) => <SelectItem key={kind} value={kind}>{KIND_LABELS[kind]}</SelectItem>)}
                </SelectContent>
              </Select>
              <Button size="sm" onClick={() => void addHost()} disabled={!newHost.trim()} data-testid="source-control-add-host">Add</Button>
              <Button size="sm" variant="outline" onClick={() => void refresh()} data-testid="source-control-rescan">Rescan</Button>
            </div>
          }
        />
      </div>
    </SettingsSubsection>
  );
}
