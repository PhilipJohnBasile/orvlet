/* oxlint-disable eslint(max-lines) -- Connections, their form, profile import/export and the tab frame share the session state. */
// Remote Files view (specs/remote-files.md): connections (SFTP, WebDAV, S3, FTP), the two-pane browser,
// folder sync, publishing and SSH tunnels. Opened from the command palette ("Open Remote Files").
import { useCallback, useEffect, useState } from "react";
import type { IRemoteFilesService } from "@orvlet/services";
import type { RemoteFilesEndpoint, RemoteFilesEndpointInput, RemoteFilesSessionView } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { describeUnknownHostKeyPrompt, retryWithHostKeyConfirmation } from "@/lib/sshHostKeyConfirmation.js";
import { cn } from "@/components/lib/utils.js";
import { RemoteFilesBrowser } from "./RemoteFilesBrowser.js";
import { RemoteFilesSyncPanel } from "./RemoteFilesSyncPanel.js";
import { RemoteFilesTunnelsPanel } from "./RemoteFilesTunnelsPanel.js";
import { describeEndpoint, KIND_LABELS, passwordPromptText, remoteFilesPasswordKey, switchDraftKind, useRemoteFilesService } from "./remoteFilesUi.js";

type Draft = RemoteFilesEndpointInput & { port?: number };

const emptyDraft = (): Draft => ({ name: "", kind: "sftp", host: "", port: 22, username: "", privateKeyPath: "", jumpHosts: "", url: "", region: "", bucket: "", initialPath: "" });

function cleanDraft(draft: Draft): RemoteFilesEndpointInput {
  const pick = (value: string | undefined) => (value?.trim() ? value.trim() : undefined);
  if (draft.kind === "s3") {
    return {
      ...(draft.id ? { id: draft.id } : {}),
      name: draft.name.trim() || draft.bucket?.trim() || "S3",
      kind: "s3",
      url: pick(draft.url),
      region: pick(draft.region),
      bucket: pick(draft.bucket),
      username: pick(draft.username),
      initialPath: pick(draft.initialPath),
    };
  }
  if (draft.kind === "ftp") {
    return {
      ...(draft.id ? { id: draft.id } : {}),
      name: draft.name.trim() || draft.host?.trim() || "FTP",
      kind: "ftp",
      host: pick(draft.host),
      port: draft.port || 21,
      username: pick(draft.username),
      initialPath: pick(draft.initialPath),
    };
  }
  return draft.kind === "sftp"
    ? {
        ...(draft.id ? { id: draft.id } : {}),
        name: draft.name.trim() || `${draft.username ?? ""}@${draft.host ?? ""}`,
        kind: "sftp",
        host: pick(draft.host),
        port: draft.port || 22,
        username: pick(draft.username),
        privateKeyPath: pick(draft.privateKeyPath),
        jumpHosts: pick(draft.jumpHosts),
        ...(draft.forwardAgent ? { forwardAgent: true } : {}),
        ...(draft.forwardAgent && draft.forwardAgentSource === "secure-enclave" ? { forwardAgentSource: "secure-enclave" as const } : {}),
        initialPath: pick(draft.initialPath),
      }
    : {
        ...(draft.id ? { id: draft.id } : {}),
        name: draft.name.trim() || draft.url?.trim() || "WebDAV",
        kind: "webdav",
        url: pick(draft.url),
        username: pick(draft.username),
        initialPath: pick(draft.initialPath),
      };
}

function EndpointForm({ draft, onChange, onSave, onCancel, busy }: { draft: Draft; onChange: (draft: Draft) => void; onSave: () => void; onCancel: () => void; busy: boolean }) {
  const platform = usePlatform();
  const field = (key: keyof Draft, label: string, placeholder = "") => (
    <label className="block text-ui-sm">
      <span className="mb-0.5 block text-foreground-subtle">{label}</span>
      <Input
        aria-label={label}
        placeholder={placeholder}
        value={String(draft[key] ?? "")}
        onChange={(event) => onChange({ ...draft, [key]: key === "port" ? Number(event.target.value) || undefined : event.target.value })}
      />
    </label>
  );
  return (
    <div className="space-y-2 rounded-lg border border-border p-3" data-testid="remote-files-endpoint-form">
      <div className="flex gap-2 text-ui-sm">
        {(["sftp", "webdav", "s3", "ftp"] as const).map((kind) => (
          <button
            key={kind}
            type="button"
            data-remote-files-kind={kind}
            aria-pressed={draft.kind === kind}
            className={cn("rounded-md px-2 py-0.5", draft.kind === kind ? "bg-accent text-accent-foreground" : "text-foreground-subtle")}
            onClick={() => onChange(switchDraftKind(draft, kind))}
          >
            {KIND_LABELS[kind]}
          </button>
        ))}
      </div>
      {field("name", "Name", "My server")}
      {draft.kind === "sftp" ? (
        <>
          <div className="grid grid-cols-[1fr_6rem] gap-2">
            {field("host", "Host", "server.example.com")}
            {field("port", "Port", "22")}
          </div>
          {field("username", "User name")}
          <div className="flex items-end gap-1">
            <div className="flex-1">{field("privateKeyPath", "Private key (optional; the SSH agent is used otherwise)", "~/.ssh/id_ed25519")}</div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => void platform.selectFile().then((path) => path && onChange({ ...draft, privateKeyPath: path }))}
            >
              Choose…
            </Button>
          </div>
          {field("jumpHosts", "Jump hosts (optional, like ssh -J)", "user@bastion.example.com:22")}
          <label className="flex items-start gap-1 text-ui-sm" title="Anyone with root on the server can use your agent while you are connected">
            <input type="checkbox" className="mt-1" checked={Boolean(draft.forwardAgent)} onChange={(event) => onChange({ ...draft, forwardAgent: event.target.checked })} />
            <span>Forward my SSH agent to terminals on this server (only for servers you trust)</span>
          </label>
          {draft.forwardAgent ? (
            <div className="block text-ui-sm">
              <span className="mb-0.5 block text-foreground-subtle">Agent to forward</span>
              <Select
                value={draft.forwardAgentSource === "secure-enclave" ? "secure-enclave" : "user"}
                onValueChange={(value) =>
                  onChange({ ...draft, forwardAgentSource: value === "secure-enclave" ? "secure-enclave" : "user" })
                }
              >
                <SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Agent to forward">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="user">My SSH agent</SelectItem>
                  <SelectItem value="secure-enclave">Orvlet Secure Enclave keys</SelectItem>
                </SelectContent>
              </Select>
            </div>
          ) : null}
        </>
      ) : draft.kind === "s3" ? (
        <>
          {field("url", "Service URL", "https://s3.eu-central-1.amazonaws.com")}
          <div className="grid grid-cols-2 gap-2">
            {field("bucket", "Bucket", "team-files")}
            {field("region", "Region", "us-east-1")}
          </div>
          {field("username", "Access key ID")}
          <p className="text-ui-xs text-foreground-subtle">The secret access key is asked for when connecting.</p>
        </>
      ) : draft.kind === "ftp" ? (
        <>
          <div className="grid grid-cols-[1fr_6rem] gap-2">
            {field("host", "Host", "192.168.1.20")}
            {field("port", "Port", "21")}
          </div>
          {field("username", "User name (optional; anonymous otherwise)")}
          <p className="text-ui-xs text-foreground-subtle">
            FTP sends the password in clear text, so it works only on this Mac and private networks.
          </p>
        </>
      ) : (
        <>
          {field("url", "URL", "https://nas.example.com/dav/")}
          {field("username", "User name (optional)")}
        </>
      )}
      {field("initialPath", "Open this folder first (optional)")}
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="button" size="sm" disabled={busy} onClick={onSave} data-testid="remote-files-save-endpoint">
          Save
        </Button>
      </div>
    </div>
  );
}

function PasswordPrompt({ endpoint, onSubmit, onCancel }: { endpoint: RemoteFilesEndpoint; onSubmit: (password: string, remember: boolean) => void; onCancel: () => void }) {
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(false);
  return (
    <div className="space-y-2 rounded-lg border border-border p-3 text-ui-sm" data-testid="remote-files-password">
      <p>{passwordPromptText(endpoint)}</p>
      <Input
        type="password"
        autoFocus
        aria-label="Password"
        value={password}
        autoComplete="off"
        onChange={(event) => setPassword(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") onSubmit(password, remember);
        }}
      />
      <label className="flex items-center gap-1">
        <input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} /> Remember in the secure credential store
      </label>
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="button" size="sm" onClick={() => onSubmit(password, remember)}>
          Connect
        </Button>
      </div>
    </div>
  );
}

function ProfilesSection({ service, endpoints, onImported }: { service: IRemoteFilesService; endpoints: RemoteFilesEndpoint[]; onImported: () => void }) {
  const platform = usePlatform();
  const services = useServices();
  const [password, setPassword] = useState("");
  const [status, setStatus] = useState("");
  const [pending, setPending] = useState<{ endpoints: RemoteFilesEndpoint[]; passwords: Record<string, string> } | null>(null);

  const exportProfiles = async () => {
    setStatus("");
    try {
      const passwords: Record<string, string> = {};
      if (password) {
        for (const endpoint of endpoints) {
          const saved = await services.credentialService.load(remoteFilesPasswordKey(endpoint.id)).catch(() => null);
          if (saved) passwords[endpoint.id] = saved;
        }
      }
      const bundle = await service.exportProfiles({ endpointIds: endpoints.map((endpoint) => endpoint.id), ...(password ? { password, passwords } : {}) });
      const data = new TextEncoder().encode(`${JSON.stringify(bundle, null, 2)}\n`);
      const result = await platform.saveFile?.({ data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer, suggestedName: "orvlet-connections.json" });
      if (result && "canceled" in result && result.canceled) return;
      setStatus(password ? `Exported ${endpoints.length} connections, encrypted with your password.` : `Exported ${endpoints.length} connections without passwords.`);
    } catch (error) {
      setStatus(getErrorMessage(error));
    }
  };

  const readImport = async () => {
    setStatus("");
    const path = await platform.selectFile();
    if (!path) return;
    try {
      setPending(await service.readProfiles({ path, ...(password ? { password } : {}) }));
    } catch (error) {
      setStatus(getErrorMessage(error));
    }
  };

  const confirmImport = async () => {
    if (!pending) return;
    try {
      const { added, idMap } = await service.importProfiles({ endpoints: pending.endpoints });
      for (const [oldId, value] of Object.entries(pending.passwords)) {
        const newId = idMap[oldId];
        if (newId) await services.credentialService.save(remoteFilesPasswordKey(newId), value);
      }
      setStatus(`Imported ${added.length} connections.`);
      setPending(null);
      onImported();
    } catch (error) {
      setStatus(getErrorMessage(error));
    }
  };

  return (
    <div className="space-y-2 border-t border-border pt-3 text-ui-sm" data-testid="remote-files-profiles">
      <p className="font-medium">Export or import connections</p>
      <Input type="password" aria-label="File password" placeholder="Password (optional; encrypts the file and includes saved passwords)" value={password} onChange={(event) => setPassword(event.target.value)} />
      <div className="flex gap-2">
        <Button type="button" size="sm" variant="secondary" disabled={endpoints.length === 0} onClick={() => void exportProfiles()}>
          Export…
        </Button>
        <Button type="button" size="sm" variant="secondary" onClick={() => void readImport()}>
          Import…
        </Button>
      </div>
      {pending ? (
        <div className="space-y-1 rounded border border-border p-2">
          <p>Add these {pending.endpoints.length} connections?</p>
          <ul className="list-inside list-disc text-foreground-subtle">
            {pending.endpoints.map((endpoint) => (
              <li key={endpoint.id}>
                {endpoint.name} — {describeEndpoint(endpoint)}
                {pending.passwords[endpoint.id] ? " (with password)" : ""}
              </li>
            ))}
          </ul>
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={() => setPending(null)}>
              Cancel
            </Button>
            <Button type="button" size="sm" onClick={() => void confirmImport()}>
              Add connections
            </Button>
          </div>
        </div>
      ) : null}
      {status ? <p role="status">{status}</p> : null}
    </div>
  );
}

export function RemoteFilesView({ workspacePath, workspaceIdentity }: { workspacePath: string; workspaceIdentity?: string }) {
  const service = useRemoteFilesService();
  const services = useServices();
  const confirmDialog = useConfirmDialog();
  const [endpoints, setEndpoints] = useState<RemoteFilesEndpoint[]>([]);
  const [session, setSession] = useState<RemoteFilesSessionView | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [passwordFor, setPasswordFor] = useState<RemoteFilesEndpoint | null>(null);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [localStart, setLocalStart] = useState(workspacePath);

  const refresh = useCallback(async () => {
    if (!service) return;
    setEndpoints(await service.listEndpoints());
    const sessions = await service.listSessions();
    setSession((current) => (current && sessions.some((item) => item.sessionId === current.sessionId) ? current : sessions[0] ?? null));
  }, [service]);
  useEffect(() => {
    void refresh().catch((error: unknown) => setStatus(getErrorMessage(error)));
  }, [refresh]);
  useEffect(() => {
    if (!service) return;
    // Reconnection status of the open connection (specs/remote-files.md).
    const subscription = service.onDidChangeSessions((sessions) =>
      setSession((current) => (current ? sessions.find((item) => item.sessionId === current.sessionId) ?? null : current)),
    );
    return () => subscription.dispose();
  }, [service]);
  useEffect(() => {
    // A remote workspace path is not a folder on this Mac; start in the home folder instead.
    if (!service) return;
    void service
      .listDirectory({ sessionId: null, path: workspacePath })
      .then(() => setLocalStart(workspacePath))
      .catch(() => service.homePath({ sessionId: null }).then(setLocalStart));
  }, [service, workspacePath]);

  if (!service) {
    return <p className="p-6 text-ui-base text-foreground-subtle">Remote Files is available in the desktop app.</p>;
  }

  const connect = async (endpoint: RemoteFilesEndpoint, password?: string, remember = false) => {
    setBusy(true);
    setStatus("");
    try {
      const saved = password ?? (await services.credentialService.load(remoteFilesPasswordKey(endpoint.id)).catch(() => null)) ?? undefined;
      const result = await retryWithHostKeyConfirmation(
        async (confirmedHostKeys) => {
          try {
            return { success: true, value: await service.connect({ endpointId: endpoint.id, ...(saved ? { password: saved } : {}), confirmedHostKeys }) };
          } catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) };
          }
        },
        (problem) =>
          confirmDialog({ ...describeUnknownHostKeyPrompt(problem), testId: "ssh-host-key-confirm", confirmLabel: "Trust and connect", cancelLabel: "Cancel" }),
      );
      if (!result.success || !result.value) {
        const message = getErrorMessage(result.error ?? "Connection failed");
        // A missing or wrong password: ask for one.
        if (!password && /authentication|401|403|password|SignatureDoesNotMatch|InvalidAccessKeyId/iu.test(message)) setPasswordFor(endpoint);
        setStatus(message);
        return;
      }
      if (password && remember) await services.credentialService.save(remoteFilesPasswordKey(endpoint.id), password);
      setSession(result.value);
      setPasswordFor(null);
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    if (!session) return;
    await service.disconnect({ sessionId: session.sessionId });
    setSession(null);
  };

  return (
    <div className="flex h-full min-h-0 flex-1 gap-4 p-4" data-testid="remote-files-view">
      <aside className="flex w-72 shrink-0 flex-col gap-3 overflow-y-auto">
        <div className="flex items-center justify-between">
          <h2 className="text-ui-lg font-semibold">Connections</h2>
          <Button type="button" size="sm" variant="secondary" onClick={() => setDraft(emptyDraft())} data-testid="remote-files-add-endpoint">
            Add
          </Button>
        </div>
        {draft ? (
          <EndpointForm
            draft={draft}
            busy={busy}
            onChange={setDraft}
            onCancel={() => setDraft(null)}
            onSave={() =>
              void service
                .saveEndpoint(cleanDraft(draft))
                .then(() => setDraft(null))
                .then(refresh)
                .catch((error: unknown) => setStatus(getErrorMessage(error)))
            }
          />
        ) : null}
        <ul className="space-y-1" data-testid="remote-files-endpoints">
          {endpoints.length === 0 ? <li className="text-ui-sm text-foreground-subtle">No connections yet.</li> : null}
          {endpoints.map((endpoint) => {
            const active = session?.endpointId === endpoint.id;
            return (
              <li key={endpoint.id} className={cn("rounded-lg border px-2 py-1.5", active ? "border-primary" : "border-border")}>
                <div className="truncate text-ui-base font-medium">{endpoint.name}</div>
                <div className="truncate text-ui-xs text-foreground-subtle" title={describeEndpoint(endpoint)}>
                  {describeEndpoint(endpoint)}
                </div>
                {active && session && (session.status !== "connected" || session.statusDetail) ? (
                  <div className={cn("text-ui-xs", session.status === "failed" ? "text-destructive" : "text-foreground-subtle")} role="status" data-testid="remote-files-session-status">
                    {session.status === "reconnecting"
                      ? session.kind === "ftp"
                        ? "Connection lost. "
                        : "Reconnecting… "
                      : session.status === "failed"
                        ? "Disconnected. "
                        : ""}
                    {session.statusDetail ?? ""}
                  </div>
                ) : null}
                <div className="mt-1 flex gap-1">
                  {active ? (
                    <Button type="button" size="sm" variant="ghost" onClick={() => void disconnect()}>
                      Disconnect
                    </Button>
                  ) : (
                    <Button type="button" size="sm" disabled={busy} onClick={() => void connect(endpoint)} data-testid="remote-files-connect">
                      Connect
                    </Button>
                  )}
                  <Button type="button" size="sm" variant="ghost" onClick={() => setDraft({ ...emptyDraft(), ...endpoint })}>
                    Edit
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      void confirmDialog({ title: `Remove ${endpoint.name}?`, description: "Only the saved connection is removed; no files are deleted.", confirmLabel: "Remove", confirmVariant: "destructive" }).then(async (confirmed) => {
                        if (!confirmed) return;
                        await service.removeEndpoint({ endpointId: endpoint.id });
                        await services.credentialService.delete(remoteFilesPasswordKey(endpoint.id)).catch(() => undefined);
                        if (active) setSession(null);
                        await refresh();
                      })
                    }
                  >
                    Remove
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
        {passwordFor ? (
          <PasswordPrompt endpoint={passwordFor} onCancel={() => setPasswordFor(null)} onSubmit={(password, remember) => void connect(passwordFor, password, remember)} />
        ) : null}
        {status ? (
          <p className="whitespace-pre-line text-ui-sm text-destructive [overflow-wrap:anywhere]" role="alert" data-testid="remote-files-status">
            {status}
          </p>
        ) : null}
        <ProfilesSection service={service} endpoints={endpoints} onImported={() => void refresh()} />
      </aside>
      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        <Tabs defaultValue="files" className="flex min-h-0 flex-1 flex-col gap-3">
          <TabsList>
            <TabsTrigger value="files">Files</TabsTrigger>
            <TabsTrigger value="sync">Sync & publish</TabsTrigger>
            <TabsTrigger value="tunnels">Tunnels</TabsTrigger>
          </TabsList>
          <TabsContent value="files" className="flex min-h-0 flex-col">
            {session ? (
              <RemoteFilesBrowser key={session.sessionId} service={service} session={session} localStartPath={localStart} />
            ) : (
              <p className="text-ui-base text-foreground-subtle">Connect to a server to browse and transfer files.</p>
            )}
          </TabsContent>
          <TabsContent value="sync" className="flex min-h-0 flex-col">
            <RemoteFilesSyncPanel service={service} session={session} endpoints={endpoints} localStartPath={localStart} workspaceKey={workspaceIdentity?.trim() || workspacePath} />
          </TabsContent>
          <TabsContent value="tunnels">
            <RemoteFilesTunnelsPanel service={service} session={session} />
          </TabsContent>
        </Tabs>
      </main>
    </div>
  );
}
