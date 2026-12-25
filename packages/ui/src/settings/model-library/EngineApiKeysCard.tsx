/**
 * Local models → Engine → API keys (specs/orvlet-engine-api-keys.md). Named, revocable keys that let
 * other programs on this Mac use the loaded model. A new key is shown once, in the Create dialog;
 * Orvlet keeps only its hash.
 */
import { useCallback, useEffect, useState } from "react";
import { CopyIcon, KeyRoundIcon, Loader2Icon, PlusIcon, RefreshCwIcon, Trash2Icon } from "lucide-react";
import {
  ORVLET_ENGINE_API_KEYS_DEFAULT_PORT,
  type OrvletEngineApiKeyScope,
  type OrvletEngineApiKeysView,
  type OrvletEngineNamedKeyView,
} from "@orvlet/shared";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog.js";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { useServices } from "@/hooks/useServices.js";
import { useAgentManagerProjects } from "@/agent-manager/useAgentManagerData.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { SwitchRow } from "@/settings/SettingsFormRows.js";
import { describe } from "@/settings/local-models/localModelsShared.js";

const SCOPE_LABEL: Record<OrvletEngineApiKeyScope, string> = {
  inference: "Chat, completions and embeddings",
  "models:read": "List models",
  mcp: "MCP tools of a project, each approved in Orvlet",
  media: "Videos made by a project's media jobs (/v1/videos)",
};

function dateText(milliseconds: number): string {
  return new Date(milliseconds).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

/** One line under a key's name: prefix, scopes, dates. */
export function apiKeyDetail(key: OrvletEngineNamedKeyView): string {
  const parts = [
    `${key.prefix}…`,
    key.scopes.map((scope) => SCOPE_LABEL[scope]).join(", "),
    `created ${dateText(key.createdAt)}`,
    key.lastUsedAt ? `last used ${dateText(key.lastUsedAt)}` : "never used",
  ];
  if (key.expiresAt) parts.push(key.expired ? `expired ${dateText(key.expiresAt)}` : `expires ${dateText(key.expiresAt)}`);
  if (key.workspace && key.scopes.includes("mcp")) parts.push(`MCP servers of ${key.workspace.name}`);
  if (key.workspace && key.scopes.includes("media")) parts.push(`videos into ${key.workspace.name}`);
  if (key.toolRules.length > 0) parts.push(`${key.toolRules.length} tool${key.toolRules.length === 1 ? "" : "s"} allowed without asking`);
  if (key.toolsBlocked) parts.push("tool calls blocked");
  if (key.useProjectRules) parts.push("project allow rules apply");
  return parts.join(" · ");
}

export function EngineApiKeysCard({ active }: { active: boolean }) {
  const { providerSettingsService } = useServices();
  const [view, setView] = useState<OrvletEngineApiKeysView | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState("");
  const [inference, setInference] = useState(true);
  const [listing, setListing] = useState(true);
  const [tools, setTools] = useState(false);
  const [videos, setVideos] = useState(false);
  const [projectRules, setProjectRules] = useState(false);
  const [projectKey, setProjectKey] = useState<string | null>(null);
  // Local projects only: a remote project's path is not its identity (specs/engine-api-mcp-tools.md).
  const projects = useAgentManagerProjects("No project").filter((project) => !project.endpointKey && !project.isNoProject);
  const projectOf = (key: string | null) => projects.find((project) => (project.workspaceIdentity?.trim() || project.workspacePath) === key);
  const [expiryDraft, setExpiryDraft] = useState("");
  const [portDraft, setPortDraft] = useState(String(ORVLET_ENGINE_API_KEYS_DEFAULT_PORT));
  const [created, setCreated] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<OrvletEngineNamedKeyView | null>(null);

  const read = useCallback(async () => {
    try {
      const next = await providerSettingsService.getOrvletEngineApiKeys();
      setView(next);
      setPortDraft(String(next.port.port));
      setError(null);
    } catch (readError) {
      logger.warn("[ModelLibrary] Reading API keys failed", readError);
      setError(describe(readError));
    }
  }, [providerSettingsService]);

  useEffect(() => {
    if (active) void read();
  }, [active, read]);

  const run = async (work: () => Promise<OrvletEngineApiKeysView>, done?: string) => {
    setBusy(true);
    try {
      setView(await work());
      setError(null);
      if (done) toast(done);
    } catch (actionError) {
      logger.warn("[ModelLibrary] API key action failed", actionError);
      toast(describe(actionError), { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  const create = async () => {
    const scopes: OrvletEngineApiKeyScope[] = [
      ...(inference ? ["inference" as const] : []),
      ...(listing ? ["models:read" as const] : []),
      ...(tools ? ["mcp" as const] : []),
      ...(videos ? ["media" as const] : []),
    ];
    const project = projectOf(projectKey);
    if (tools && !project) return toast("Choose the project whose MCP servers the key may use.", { variant: "warning" });
    if (videos && !project) return toast("Choose the project whose media jobs make the key's videos.", { variant: "warning" });
    const days = expiryDraft.trim() === "" ? undefined : Number(expiryDraft);
    if (!name.trim()) return toast("Name the key, for example after the app that will use it.", { variant: "warning" });
    if (scopes.length === 0) return toast("Choose at least one thing the key may do.", { variant: "warning" });
    if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > 365)) {
      return toast("Expiry is 1 to 365 days, or empty for none.", { variant: "warning" });
    }
    setBusy(true);
    try {
      const result = await providerSettingsService.createOrvletEngineApiKey({
        name: name.trim(),
        scopes,
        ...(days !== undefined ? { expiresInDays: days } : {}),
        ...(tools && projectRules ? { useProjectRules: true } : {}),
        ...((tools || videos) && project
          ? {
              workspace: {
                workspacePath: project.workspacePath,
                ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
                name: project.label.slice(0, 256),
              },
            }
          : {}),
      });
      setView(result.view);
      setCreated(result.key);
      setName("");
      setExpiryDraft("");
    } catch (createError) {
      logger.warn("[ModelLibrary] Creating an API key failed", createError);
      toast(describe(createError), { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  const copyCreated = async () => {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(created);
      toast("API key copied.");
    } catch (copyError) {
      logger.warn("[ModelLibrary] Copying the API key failed", copyError);
      toast(describe(copyError), { variant: "warning" });
    }
  };

  const setFixedPort = (fixed: boolean) => {
    const port = Number(portDraft);
    if (!Number.isInteger(port) || port < 1024 || port > 65_535) {
      toast("Choose a port from 1024 to 65535.", { variant: "warning" });
      return;
    }
    void run(() => providerSettingsService.setOrvletEngineApiKeysPort({ fixed, port }));
  };

  if (!view) {
    return (
      <SettingsGroupCard>
        <div className="px-4 py-3" data-testid="engine-api-keys">
          {error ? (
            <div className="flex flex-wrap items-center gap-2" role="alert">
              <p className="text-ui-sm text-destructive">{error}</p>
              <Button type="button" size="sm" variant="outline" onClick={() => void read()}>
                <RefreshCwIcon aria-hidden="true" />
                Retry
              </Button>
            </div>
          ) : (
            <p className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
              <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
              Reading API keys…
            </p>
          )}
        </div>
      </SettingsGroupCard>
    );
  }

  const endpoint = view.gateway ? `http://127.0.0.1:${view.gateway.port}/v1` : null;
  const portNote =
    view.gateway?.fallback && view.port.fixed ? ` Port ${view.port.port} was busy; using ${view.gateway.port}.` : "";

  return (
    <SettingsGroupCard>
      <div data-testid="engine-api-keys">
        <div className="px-4 py-3">
          <p className="text-ui-base font-medium text-foreground">API keys</p>
          <p className="mt-1 text-ui-sm text-foreground-subtle">
            {view.gatewayError ? `${view.gatewayError} ` : ""}
            {endpoint
              ? `Other programs on this Mac use ${endpoint} with a key.${portNote}`
              : "Keys work while the Orvlet Engine runs; other programs then use its key address on this Mac."}{" "}
            A key can use the loaded model only. It cannot load models, read the monitor or change settings, and it
            never reaches other devices.
          </p>
        </div>
        {view.keys.length > 0 ? (
          <ul className="border-t border-border" data-testid="engine-api-keys-list">
            {view.keys.map((key) => (
              <li key={key.id} className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2 last:border-b-0">
                <div className="min-w-0">
                  <p className="truncate text-ui-base text-foreground">{key.name}</p>
                  <p className={key.expired ? "text-ui-xs text-warning" : "text-ui-xs text-foreground-subtle"}>{apiKeyDetail(key)}</p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {key.toolRules.length > 0 || key.toolsBlocked ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      data-testid={`engine-api-keys-reset-tools-${key.id}`}
                      onClick={() =>
                        void run(() => providerSettingsService.resetOrvletEngineApiKeyTools(key.id), "Every tool call of this key asks again.")
                      }
                    >
                      Reset tool permissions
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    data-testid={`engine-api-keys-revoke-${key.id}`}
                    onClick={() => setRevoking(key)}
                  >
                    <Trash2Icon aria-hidden="true" />
                    Revoke
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        ) : null}
        <div className="space-y-2 border-t border-border px-4 py-3">
          <p className="text-ui-base font-medium text-foreground">Create a key</p>
          <Input
            aria-label="Key name"
            placeholder="Name, for example the app that will use it"
            value={name}
            maxLength={64}
            disabled={busy}
            data-testid="engine-api-keys-name"
            onChange={(event) => setName(event.target.value)}
          />
          <label className="flex items-center gap-2 text-ui-base text-foreground">
            <Checkbox checked={inference} disabled={busy} onCheckedChange={(checked) => setInference(checked === true)} />
            {SCOPE_LABEL.inference}
          </label>
          <label className="flex items-center gap-2 text-ui-base text-foreground">
            <Checkbox checked={listing} disabled={busy} onCheckedChange={(checked) => setListing(checked === true)} />
            {SCOPE_LABEL["models:read"]}
          </label>
          <label className="flex items-center gap-2 text-ui-base text-foreground">
            <Checkbox checked={tools} disabled={busy} onCheckedChange={(checked) => setTools(checked === true)} data-testid="engine-api-keys-mcp" />
            {SCOPE_LABEL.mcp}
          </label>
          <label className="flex items-center gap-2 text-ui-base text-foreground">
            <Checkbox checked={videos} disabled={busy} onCheckedChange={(checked) => setVideos(checked === true)} data-testid="engine-api-keys-media" />
            {SCOPE_LABEL.media}
          </label>
          {tools || videos ? (
            <Select value={projectKey ?? ""} disabled={busy || projects.length === 0} onValueChange={setProjectKey}>
              <SelectTrigger size="lg" className="w-full min-w-0 justify-between" aria-label={tools ? "Use MCP servers from" : "Make videos in"} data-testid="engine-api-keys-project">
                <SelectValue placeholder={projects.length === 0 ? "Open a local project first" : tools ? "Use MCP servers from…" : "Make videos in…"} />
              </SelectTrigger>
              <SelectContent>
                {projects.map((project) => {
                  const key = project.workspaceIdentity?.trim() || project.workspacePath;
                  return (
                    <SelectItem key={key} value={key}>
                      {project.label}
                    </SelectItem>
                  );
                })}
              </SelectContent>
            </Select>
          ) : null}
          {tools ? (
            <label className="flex items-center gap-2 text-ui-base text-foreground">
              <Checkbox checked={projectRules} disabled={busy} onCheckedChange={(checked) => setProjectRules(checked === true)}
                data-testid="engine-api-keys-project-rules" />
              Let this project's allow rules run tools without asking (off: every call asks)
            </label>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <Input
              className="w-40"
              inputMode="numeric"
              aria-label="Expires after days"
              placeholder="Expires in days"
              value={expiryDraft}
              disabled={busy}
              onChange={(event) => setExpiryDraft(event.target.value)}
            />
            <Button type="button" size="sm" disabled={busy} onClick={() => void create()} data-testid="engine-api-keys-create">
              <PlusIcon aria-hidden="true" />
              Create key
            </Button>
          </div>
        </div>
        <SwitchRow
          label="Use a fixed port"
          description="Off: the engine picks a free port each time it starts. On: it uses this port, and does not start the key listener when another program holds it (a program that takes the port first would receive the keys clients send)."
          checked={view.port.fixed}
          disabled={busy}
          testId="engine-api-keys-fixed-port"
          onChange={setFixedPort}
        />
        <SettingsRow
          label="Port"
          description="From 1024 to 65535. Changing it restarts the key listener."
          control={
            <Input
              inputMode="numeric"
              aria-label="API key port"
              value={portDraft}
              disabled={busy}
              data-testid="engine-api-keys-port"
              onChange={(event) => setPortDraft(event.target.value)}
              onBlur={() => {
                if (view.port.fixed && portDraft !== String(view.port.port)) setFixedPort(true);
              }}
            />
          }
        />
      </div>

      <AlertDialog open={created !== null} onOpenChange={(open) => (open ? undefined : setCreated(null))}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Copy your new API key</AlertDialogTitle>
            <AlertDialogDescription>
              This is the only time the key is shown. Orvlet keeps only a hash of it; if you lose it, revoke it and create
              another.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <code className="block break-all rounded-md bg-surface px-3 py-2 text-ui-sm text-foreground" data-testid="engine-api-keys-created">
            {created}
          </code>
          <AlertDialogFooter>
            <Button type="button" variant="outline" onClick={() => void copyCreated()}>
              <CopyIcon aria-hidden="true" />
              Copy key
            </Button>
            <AlertDialogAction onClick={() => setCreated(null)}>
              <KeyRoundIcon aria-hidden="true" />
              Done
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={revoking !== null} onOpenChange={(open) => (open ? undefined : setRevoking(null))}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke “{revoking?.name}”?</AlertDialogTitle>
            <AlertDialogDescription>
              Programs using this key stop working at once, and answers they are receiving now are cut off.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const target = revoking;
                setRevoking(null);
                if (target) void run(() => providerSettingsService.revokeOrvletEngineApiKey(target.id), "API key revoked.");
              }}
            >
              Revoke
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsGroupCard>
  );
}
