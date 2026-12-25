import { useEffect, useRef, useState } from "react";
import type { IOrvletSessionService, IProviderSettingsService } from "@orvlet/services";
import type { OrvletSessionInfo } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";

export function AgentProfileProviderSetup({ settingsService, sessionService, workspace }: {
  settingsService: Pick<IProviderSettingsService, "getAgentProfileProviderSettings" | "saveAgentProfileProvider">;
  sessionService: Pick<IOrvletSessionService, "listSessions">;
  workspace: { workspacePath: string; workspaceIdentity?: string; remoteSessionId?: string };
}) {
  const [sessions, setSessions] = useState<OrvletSessionInfo[]>([]);
  const [sessionId, setSessionId] = useState("");
  const [reloadVersion, setReloadVersion] = useState(0);
  const [loaded, setLoaded] = useState<(Awaited<ReturnType<typeof settingsService.getAgentProfileProviderSettings>> & { owner: typeof settingsService }) | null>(null);
  const [providerId, setProviderId] = useState(""); const [modelId, setModelId] = useState(""); const [baseUrl, setBaseUrl] = useState("");
  const [message, setMessage] = useState(""); const [saving, setSaving] = useState(false);
  const keyInput = useRef<HTMLInputElement>(null); const generation = useRef(0);
  const { workspacePath, workspaceIdentity, remoteSessionId } = workspace;
  useEffect(() => {
    let cancelled = false;
    void sessionService.listSessions({ workspacePath, workspaceIdentity, remoteSessionId, includeArchived: false }).then(
      value => { if (!cancelled) setSessions(value); }, () => { if (!cancelled) setMessage("Profile tasks could not be loaded."); });
    return () => { cancelled = true; };
  }, [sessionService, workspacePath, workspaceIdentity, remoteSessionId]);
  useEffect(() => {
    const current = ++generation.current;
    setLoaded(null); setMessage(""); setSaving(false);
    if (keyInput.current) keyInput.current.value = "";
    if (sessionId) void settingsService.getAgentProfileProviderSettings({ sessionId, workspacePath, workspaceIdentity, remoteSessionId }).then(value => {
      if (generation.current !== current) return;
      setLoaded({ ...value, owner: settingsService }); setProviderId(value.providerId); setModelId(value.modelId); setBaseUrl(value.baseUrl);
    }, () => { if (generation.current === current) setMessage("Select a task created with an isolated profile, then try again."); });
    return () => { generation.current++; if (keyInput.current) keyInput.current.value = ""; };
  }, [settingsService, sessionId, workspacePath, workspaceIdentity, remoteSessionId, reloadVersion]);
  const save = async () => {
    if (!loaded || loaded.owner !== settingsService || saving) return;
    const current = generation.current; const apiKey = keyInput.current?.value ?? "";
    setSaving(true); setMessage("");
    try {
      const value = await settingsService.saveAgentProfileProvider({ sessionId, workspacePath, workspaceIdentity, remoteSessionId,
        profileRevision: loaded.profileRevision, providerRevision: loaded.providerRevision,
        providerId: providerId.trim(), modelId: modelId.trim(), baseUrl: baseUrl.trim(), ...(apiKey ? { apiKey } : {}) });
      if (generation.current !== current) return;
      setLoaded({ ...value, owner: settingsService }); setMessage("Saved. Reopen the task to use these settings.");
      if (keyInput.current?.value === apiKey) keyInput.current.value = "";
    } catch { if (generation.current === current) setMessage("Profile settings could not be saved. Reload the profile and try again."); }
    finally { if (generation.current === current) setSaving(false); }
  };
  return <SettingsGroupCard><div className="space-y-3 px-4 py-3">
    <p className="text-ui-base font-medium text-foreground">Profile provider setup</p>
    <p className="text-ui-caption text-foreground-subtle">Choose an existing task with an isolated profile. Its OpenAI-compatible provider settings and saved key belong to that profile.</p>
    <Select value={sessionId} onValueChange={value => { generation.current++; setLoaded(null); if (keyInput.current) keyInput.current.value = ""; setSessionId(value); }}>
      <SelectTrigger aria-label="Profile task"><SelectValue placeholder="Choose a profile task" /></SelectTrigger>
      <SelectContent>{sessions.map(session => <SelectItem key={session.sessionId} value={session.sessionId}>{session.title || session.sessionId}</SelectItem>)}</SelectContent>
    </Select>
    {sessionId ? <Button type="button" variant="ghost" onClick={() => setReloadVersion(value => value + 1)}>Reload profile</Button> : null}
    {loaded?.owner === settingsService ? <form className="space-y-2" onSubmit={event => { event.preventDefault(); void save(); }}>
      <p className="text-ui-caption text-foreground-subtle">{loaded.profileName}</p>
      <Input aria-label="Profile provider ID" placeholder="Provider ID" value={providerId} onChange={event => setProviderId(event.target.value)} required />
      <Input aria-label="Profile model ID" placeholder="Model ID" value={modelId} onChange={event => setModelId(event.target.value)} required />
      <Input aria-label="Profile endpoint" placeholder="Endpoint URL" value={baseUrl} onChange={event => setBaseUrl(event.target.value)} required />
      <Input ref={keyInput} aria-label="Profile replacement API key" type="password" autoComplete="new-password" placeholder={loaded.hasApiKey ? "Saved key; leave empty to keep" : "API key (if required)"} />
      <Button type="submit" disabled={saving}>{saving ? "Saving…" : "Save profile provider"}</Button>
    </form> : null}
    {message ? <p role="status" className="text-ui-caption">{message}</p> : null}
  </div></SettingsGroupCard>;
}
