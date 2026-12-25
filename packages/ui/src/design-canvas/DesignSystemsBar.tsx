// Design systems on the design canvas (specs/design-systems.md, "Interface"): import a package,
// version a selection of its licensed resources and apply a version to the board's prototypes.
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ArtifactSummary } from "@orvlet/services";
import type {
  DesignSystemImportReport,
  DesignSystemResource,
  DesignSystemSummary,
} from "@orvlet/shared/design-systems";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import type { ArtifactSidePaneTab } from "@/artifacts/artifactSidePaneTab.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useReviewComments } from "@/hooks/useReviewComments.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { DesignSystemFromCodebase } from "./DesignSystemFromCodebase.js";
import { buildDesignRemixRequest, parseDesignRemix } from "./designRemix.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";

// The default design system lives in the workspace's design-system library so it applies to every
// process that creates a design; an older host falls back to per-viewer storage.
const defaultKey = (scope: { workspacePath: string; workspaceIdentity?: string }) =>
  `orvlet.design-system-default:${scope.workspaceIdentity?.trim() || scope.workspacePath}`;
const readDefault = (key: string): string => {
  try {
    return globalThis.localStorage?.getItem(key) ?? "";
  } catch {
    return "";
  }
};
const writeDefault = (key: string, value: string) => {
  try {
    globalThis.localStorage?.setItem(key, value);
  } catch {
    // Storage can be unavailable; the default then lasts for this session only.
  }
};

const resourceKey = (resource: Pick<DesignSystemResource, "kind" | "name">) => `${resource.kind}:${resource.name}`;

export function DesignSystemsBar({
  tab,
  prototypes,
  onApplied,
}: {
  tab: ArtifactSidePaneTab;
  prototypes: ArtifactSummary[];
  onApplied: () => void;
}) {
  const platform = usePlatform();
  const services = useWorkspaceServices(tab.workspacePath, tab.remoteSessionId, tab.workspaceIdentity);
  const { artifactService } = services;
  const comments = useReviewComments({
    taskId: tab.taskId,
    workspacePath: tab.workspacePath,
    ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
  });
  const scope = useMemo(
    () => ({
      taskId: tab.taskId,
      workspacePath: tab.workspacePath,
      ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
    }),
    [tab.taskId, tab.workspacePath, tab.workspaceIdentity],
  );
  const [systems, setSystems] = useState<DesignSystemSummary[]>([]);
  const [systemId, setSystemId] = useState("");
  const [version, setVersion] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [newVersion, setNewVersion] = useState("");
  const [report, setReport] = useState<DesignSystemImportReport | null>(null);
  const [busy, setBusy] = useState(false);
  const storageKey = defaultKey(scope);
  const [defaultId, setDefaultId] = useState(() => readDefault(storageKey));
  const [defaultVersion, setDefaultVersion] = useState("");
  const [remixOpen, setRemixOpen] = useState(false);
  const [remixPrompt, setRemixPrompt] = useState("");
  const [remixSummary, setRemixSummary] = useState("");
  const setDefault = async (id: string, version?: string) => {
    const chosen = version || systems.find((entry) => entry.systemId === id)?.versions.at(-1) || "";
    if (artifactService?.setDefaultDesignSystem && chosen) {
      try {
        await artifactService.setDefaultDesignSystem({ ...scope, systemId: id, version: chosen });
      } catch (error) {
        toast(error instanceof Error ? error.message : String(error), { variant: "warning" });
        return;
      }
      setDefaultVersion(chosen);
    } else {
      writeDefault(storageKey, id);
    }
    setDefaultId(id);
  };
  const system = systems.find((entry) => entry.systemId === systemId) ?? null;

  const refresh = useCallback(async () => {
    if (!artifactService?.listDesignSystems) return;
    try {
      const listed = await artifactService.listDesignSystems(scope);
      setSystems(listed);
      let stored = readDefault(storageKey);
      if (artifactService.getDefaultDesignSystem) {
        const hostDefault = await artifactService.getDefaultDesignSystem(scope).catch(() => null);
        if (hostDefault) {
          stored = hostDefault.systemId;
          setDefaultVersion(hostDefault.version);
        }
      }
      setDefaultId(stored);
      setSystemId((current) => (listed.some((entry) => entry.systemId === current)
          ? current
          : listed.find((entry) => entry.systemId === stored)?.systemId ?? listed[0]?.systemId ?? ""));
    } catch (error) {
      logger.warn("[design-systems] listing failed", error);
    }
  }, [artifactService, scope, storageKey]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    setSelected(new Set((system?.resources ?? []).filter((resource) => resource.selectable).map(resourceKey)));
    setVersion((current) => (system?.versions.includes(current) ? current : system?.versions.at(-1) ?? ""));
    setNewVersion(system?.version ?? "");
  }, [system]);

  if (!artifactService?.importDesignSystem) return null;

  const act = async (work: () => Promise<void>) => {
    setBusy(true);
    try {
      await work();
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  const importPackage = () =>
    act(async () => {
      const archivePath = await platform.selectFile();
      if (!archivePath) return;
      const result = await artifactService.importDesignSystem!({ ...scope, archivePath });
      setReport(result);
      await refresh();
      if (result.systemId) setSystemId(result.systemId);
    });

  const createVersion = () =>
    act(async () => {
      if (!system) return;
      const pick = (kind: DesignSystemResource["kind"]) =>
        system.resources.filter((resource) => resource.kind === kind && selected.has(resourceKey(resource))).map((resource) => resource.name);
      const { record, created } = await artifactService.createDesignSystemVersion!({
        ...scope,
        systemId: system.systemId,
        ...(newVersion.trim() ? { version: newVersion.trim() } : {}),
        selection: { tokens: pick("token"), components: pick("component"), assets: pick("asset"), fonts: pick("font") },
      });
      await refresh();
      setVersion(record.version);
      toast(created ? `Created ${record.systemId}@${record.version}.` : `${record.systemId}@${record.version} already exists with this content.`);
    });

  const apply = () =>
    act(async () => {
      if (!system || !version) return;
      let changed = 0;
      for (const prototype of prototypes) {
        const result = await artifactService.applyDesignSystem!({ ...scope, artifactPath: prototype.path, systemId: system.systemId, version });
        if (result.changed || result.created) changed += 1;
      }
      onApplied();
      toast(`Applied ${system.systemId}@${version} to ${prototypes.length} prototype${prototypes.length === 1 ? "" : "s"} (${changed} changed).`);
    });

  const remix = () =>
    act(async () => {
      if (!system || !artifactService.remixDesignSystemVersion) return;
      const sentAt = Date.now();
      const sent = await comments.sendPrompt(
        buildDesignRemixRequest({
          systemName: system.name,
          systemId: system.systemId,
          version: version || system.version,
          tokens: system.tokens ?? {},
          request: remixPrompt,
        }),
        [],
      );
      if (!sent.ok) throw new Error(sent.reason || "The remix request could not be sent.");
      let parsed = null;
      const deadline = Date.now() + 45_000;
      while (Date.now() < deadline && !parsed) {
        await new Promise((resolve) => setTimeout(resolve, 800));
        const snapshot = await services.orvletTaskService
          ?.getTaskSnapshot({ taskId: tab.taskId, workspacePath: tab.workspacePath, ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}), messageLimit: 30 })
          .catch(() => null);
        const reply = [...(snapshot?.messages ?? [])].reverse().find((message) => message.role === "assistant" && (message.timestamp ?? 0) >= sentAt - 5_000);
        parsed = parseDesignRemix(reply?.content);
      }
      if (!parsed) throw new Error("The agent did not reply with token changes. Try a more concrete request.");
      const { record } = await artifactService.remixDesignSystemVersion({
        ...scope,
        systemId: system.systemId,
        changes: parsed.changes,
      });
      setRemixSummary(`${parsed.summary || "Remixed"} Created ${record.systemId}@${record.version}.`);
      await refresh();
      setSystemId(record.systemId);
      setVersion(record.version);
      toast(`Remixed ${record.systemId}@${record.version} with ${Object.keys(parsed.changes).length} changed tokens.`);
    });

  return (
    <div className="space-y-1 border-b border-border px-2 py-1 text-ui-sm" data-testid="design-systems">
      <div className="flex flex-wrap items-center gap-1">
        <span className="text-foreground-subtle">Design system</span>
        <Button size="xs" variant="outline" disabled={busy} onClick={() => void importPackage()} data-testid="design-system-import">
          Import package…
        </Button>
        <Select value={toSelectValue(systemId)} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); return setSystemId(nextValue); }}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Design system" data-testid="design-system-select">
<SelectValue />
</SelectTrigger>
<SelectContent>
          {systems.length === 0 ? <SelectItem value={SELECT_EMPTY_VALUE}>None imported</SelectItem> : null}
          {systems.map((entry) => (
            <SelectItem value={entry.systemId} key={entry.systemId}>
              {entry.name}
            </SelectItem>
          ))}
        </SelectContent>
</Select>
        <Select value={toSelectValue(version)} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); return setVersion(nextValue); }}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Design-system version" data-testid="design-system-version">
<SelectValue />
</SelectTrigger>
<SelectContent>
          {(system?.versions.length ?? 0) === 0 ? <SelectItem value={SELECT_EMPTY_VALUE}>No versions</SelectItem> : null}
          {system?.versions.map((name) => (
            <SelectItem value={name} key={name}>
              {name}
            </SelectItem>
          ))}
        </SelectContent>
</Select>
        <Button
          size="xs"
          variant="outline"
          disabled={!system || system.systemId === defaultId}
          onClick={() => system && void setDefault(system.systemId, version)}
          data-testid="design-system-set-default"
        >
          {system && system.systemId === defaultId ? `Default${defaultVersion ? ` (${defaultVersion})` : ""}` : "Set as default"}
        </Button>
        <Button
          size="xs"
          variant="outline"
          disabled={busy || !version || prototypes.length === 0}
          onClick={() => void apply()}
          data-testid="design-system-apply"
        >
          Apply to prototypes
        </Button>
      </div>
      <DesignSystemFromCodebase
        artifactService={artifactService}
        scope={scope}
        onPublished={(publishedId) => {
          void refresh().then(() => void setSystemId(publishedId));
        }}
      />
      {systems.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1 text-ui-xs text-foreground-subtle" data-testid="design-system-list">
          {systems.map((entry) => (
            <span key={entry.systemId} data-testid="design-system-list-item" data-system={entry.systemId} data-default={entry.systemId === defaultId ? "true" : "false"}
              className={`rounded-sm border px-1 ${entry.systemId === defaultId ? "border-accent text-foreground" : "border-border"}`}>
              {entry.name} · {entry.versions.length} version{entry.versions.length === 1 ? "" : "s"}
              {entry.systemId === defaultId ? ` · default${defaultVersion ? ` ${defaultVersion}` : ""}` : ""}
            </span>
          ))}
        </div>
      ) : null}
      {system && artifactService.remixDesignSystemVersion ? (
        <details data-testid="design-system-remix" open={remixOpen} onToggle={(event) => setRemixOpen((event.currentTarget as HTMLDetailsElement).open)}>
          <summary className="cursor-pointer text-foreground-subtle">Remix in chat</summary>
          <div className="flex flex-wrap items-center gap-1 py-1">
            <input
              aria-label="Remix request"
              className="min-w-56 flex-1 rounded border border-border bg-background px-1 py-0.5 text-ui-xs"
              placeholder="Make the accent warmer and buttons less rounded"
              value={remixPrompt}
              onChange={(event) => setRemixPrompt(event.target.value)}
              data-testid="design-system-remix-prompt"
            />
            <Button size="xs" variant="outline" disabled={busy || !remixPrompt.trim()} onClick={() => void remix()} data-testid="design-system-remix-send">
              Remix
            </Button>
          </div>
          <p className="text-ui-xs text-foreground-subtle">One chat message to this task names the system and its tokens; the reply becomes a new immutable version. Designs on the old version keep it.</p>
          {remixSummary ? <p className="text-ui-xs" data-testid="design-system-remix-result">{remixSummary}</p> : null}
        </details>
      ) : null}
      {system ? (
        <details data-testid="design-system-resources">
          <summary className="cursor-pointer text-foreground-subtle">Resources for a new version</summary>
          <ul className="max-h-40 overflow-auto py-1">
            {system.resources.map((resource) => (
              <li key={resourceKey(resource)}>
                <label className="flex items-center gap-1">
                  <input
                    type="checkbox"
                    disabled={!resource.selectable}
                    checked={selected.has(resourceKey(resource))}
                    onChange={(event) => {
                      const next = new Set(selected);
                      if (event.target.checked) next.add(resourceKey(resource));
                      else next.delete(resourceKey(resource));
                      setSelected(next);
                    }}
                  />
                  <span>{resource.kind}</span>
                  <span className="font-mono">{resource.name}</span>
                  <span className="text-foreground-subtle">{resource.license ?? "no licence"}</span>
                  {resource.reason ? <span className="text-foreground-subtle">({resource.reason})</span> : null}
                </label>
              </li>
            ))}
          </ul>
          <div className="flex items-center gap-1">
            <input
              aria-label="Version name"
              className="w-24 rounded border border-border bg-background px-1 py-0.5 text-ui-xs"
              value={newVersion}
              onChange={(event) => setNewVersion(event.target.value)}
              data-testid="design-system-version-name"
            />
            <Button size="xs" variant="outline" disabled={busy || selected.size === 0} onClick={() => void createVersion()} data-testid="design-system-create-version">
              Create version
            </Button>
          </div>
        </details>
      ) : null}
      {report ? (
        <div data-testid="design-system-report">
          <p>
            {report.refused
              ? `Import refused: ${report.refused}`
              : report.noop
                ? "Identical package: nothing changed."
                : `Imported ${report.systemId}@${report.version}.`}
          </p>
          <ul className="max-h-40 overflow-auto">
            {report.items.map((item, index) => (
              <li key={`${item.kind}:${item.name}:${index}`} className="font-mono text-ui-xs">
                {item.outcome} {item.kind} {item.name}
                {item.detail ? ` (${item.detail})` : ""}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
