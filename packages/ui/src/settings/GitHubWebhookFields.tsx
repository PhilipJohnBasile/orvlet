import { useEffect, useRef, useState } from "react";
import { automationGitHubWebhookCredentialKey, PULL_REQUEST_REVIEW_PROMPT, type OrvletAutomationEventActivity } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Switch } from "@/components/ui/switch.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { EventHistory } from "@/settings/AutomationMessageTriggerFields.js";
import type { AutomationTriggerDraft } from "@/settings/AutomationTriggerFields.js";

export function GitHubWebhookFields({ draft, activity, onChange, onUsePrompt, automationId, webhookPort }: {
  draft: AutomationTriggerDraft;
  activity: readonly OrvletAutomationEventActivity[];
  onChange: (draft: AutomationTriggerDraft) => void;
  onUsePrompt?: (prompt: string) => void;
  automationId?: string;
  webhookPort?: number;
}) {
  const services = useOptionalBaseWorkspaceServices();
  const credentials = services?.credentialService ?? null;
  const settings = services?.pullRequestWatchService ?? null;
  const [storedPort, setStoredPort] = useState<number | null>(null);
  const [shown, setShown] = useState<{ id: string; value: string } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const attempt = useRef(0);
  const busyAttempt = useRef<number | null>(null);
  const latest = useRef({ credentials, draft, onChange });
  latest.current = { credentials, draft, onChange };
  useEffect(() => {
    attempt.current += 1; busyAttempt.current = null;
    setShown(null); setError(null); setPending(false);
    return () => { attempt.current += 1; };
  }, [credentials, automationId]);
  useEffect(() => {
    if (!settings || webhookPort) return;
    let active = true;
    void settings.getSettings().then((value) => { if (active) setStoredPort(value.webhookPort); }, () => {});
    return () => { active = false; };
  }, [settings, webhookPort]);
  const createSecret = async () => {
    if (!credentials || busyAttempt.current !== null) return;
    const generation = ++attempt.current;
    busyAttempt.current = generation;
    setPending(true); setError(null); setShown(null);
    try {
      const id = crypto.randomUUID();
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      const secret = `orvgh_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
      await credentials.save(automationGitHubWebhookCredentialKey(id), secret);
      if (generation !== attempt.current || latest.current.credentials !== credentials) return;
      setShown({ id, value: secret });
      latest.current.onChange({ ...latest.current.draft, githubSecretId: id });
    } catch {
      if (generation === attempt.current && latest.current.credentials === credentials) setError("The GitHub webhook secret could not be saved. Unlock the system credential store and try again.");
    } finally { if (generation === attempt.current) { busyAttempt.current = null; setPending(false); } }
  };
  const address = `http://127.0.0.1:${webhookPort ?? storedPort ?? 47811}/automations/${automationId ?? "<saved automation id>"}/github-pull-request`;
  return (
    <div className="flex flex-col gap-2" data-testid="automation-trigger-github-webhook">
      <label className="text-ui-base text-foreground-subtle" htmlFor="automation-github-webhook-repository">GitHub repository</label>
      <Input id="automation-github-webhook-repository" value={draft.githubRepository} placeholder="owner/repo" spellCheck={false} onChange={(event) => onChange({ ...draft, githubRepository: event.target.value })} />
      <label className="flex items-center gap-2 text-ui-base text-foreground-subtle">
        <Switch checked={draft.includeUpdates} aria-label="Also review new commits" onCheckedChange={(includeUpdates) => onChange({ ...draft, includeUpdates })} />
        Also review when new commits are pushed
      </label>
      <label className="flex items-center gap-2 text-ui-base text-foreground-subtle">
        <Switch checked={draft.includeDrafts} aria-label="Include draft pull requests" onCheckedChange={(includeDrafts) => onChange({ ...draft, includeDrafts })} />
        Include draft pull requests
      </label>
      <div><Button type="button" size="sm" variant="outline" disabled={!credentials || pending} onClick={() => void createSecret()}>{pending ? "Saving secret…" : draft.githubSecretId ? "Replace secret" : "Create secret"}</Button></div>
      {shown?.id === draft.githubSecretId ? <>
        <p className="break-all rounded-md bg-surface px-2 py-1 font-mono text-ui-sm text-foreground" data-testid="automation-github-webhook-secret">{shown.value}</p>
        <p className="text-ui-sm text-warning">Copy this secret now and enter it in the GitHub webhook settings. Orvlet stores it encrypted. Save the automation to use it.</p>
      </> : draft.githubSecretId ? <p className="text-ui-sm text-foreground-subtle">A secret is configured. Replacing it also requires updating GitHub.</p> : null}
      {error ? <p className="text-ui-sm text-destructive">{error}</p> : null}
      <p className="break-all text-ui-sm text-foreground-subtle">Loopback endpoint: <span className="font-mono">{address}</span></p>
      <p className="text-ui-sm text-foreground-subtle">Configure GitHub&apos;s pull request webhook with content type application/json and your secret. Route your own HTTPS endpoint to this address while Orvlet runs; Orvlet creates no tunnel or public listener. Your proxy must send the Host header <span className="font-mono">127.0.0.1:{webhookPort ?? storedPort ?? 47811}</span> (for example cloudflared&apos;s --http-host-header option); other hosts are refused. Signed deliveries start a new task in Ask before changes. Posting a review or comment asks you first.</p>
      {onUsePrompt ? <div><Button type="button" size="sm" variant="outline" onClick={() => onUsePrompt(PULL_REQUEST_REVIEW_PROMPT)}>Use the code and security review prompt</Button></div> : null}
      <EventHistory title="History" activity={activity} describe={(item) => `#${item.number} by @${item.author} · "${item.instruction}"`} />
    </div>
  );
}
