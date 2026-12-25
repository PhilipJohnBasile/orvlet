// Conversation import wizard (specs/conversation-import-wizard.md, row 1623 third slice):
// Settings → Migration. Discovery and preview are read-only; the Import button stays
// disabled until the explicit confirmation checkbox is ticked, and only then does the
// Host apply staged bundles through the existing task-bundle import owner.
import { useEffect, useRef, useState } from "react";
import type {
  ClaudeCodeSessionApplyResult,
  ClaudeCodeSessionDiscovery,
  ClaudeCodeSessionPreview,
  ConversationImportSourceId,
} from "@orvlet/shared/claude-code-session-import-wizard";
import { CONVERSATION_IMPORT_SOURCE_LABELS } from "@orvlet/shared/conversation-import-sources";
import { ConversationImportSourcePicker } from "@/settings/ConversationImportSourcePicker.js";
import { Button } from "@/components/ui/button.js";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card.js";
import { useOrvletTaskService } from "@/hooks/useOrvletTaskService.js";

export interface ConversationImportPort {
  discoverClaudeCodeSessions: (params: {
    workspacePath: string;
    workspaceIdentity?: string;
    source?: ConversationImportSourceId;
  }) => Promise<ClaudeCodeSessionDiscovery>;
  stageClaudeCodeSessionImport: (params: {
    workspacePath: string;
    workspaceIdentity?: string;
    paths: string[];
    source?: ConversationImportSourceId;
  }) => Promise<ClaudeCodeSessionPreview>;
  applyClaudeCodeSessionImport: (params: {
    workspacePath: string;
    workspaceIdentity?: string;
    token: string;
    dedupeKeys: string[];
  }) => Promise<ClaudeCodeSessionApplyResult>;
  releaseClaudeCodeSessionImport: (params: {
    workspacePath: string;
    workspaceIdentity?: string;
    token: string;
  }) => Promise<void>;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const formatBytes = (bytes: number) =>
  bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KiB`;

export function ConversationImportWizard({
  port,
  workspacePath,
  workspaceIdentity,
  onOpenTask,
  defaultSource = "claude-code",
}: {
  port: ConversationImportPort | null;
  workspacePath: string | null;
  workspaceIdentity?: string;
  onOpenTask?: (taskId: string) => void;
  /** The source selected when the wizard opens (onboarding opens on Codex). */
  defaultSource?: ConversationImportSourceId;
}) {
  const [importSource, setImportSource] = useState<ConversationImportSourceId>(defaultSource);
  const sourceLabel = CONVERSATION_IMPORT_SOURCE_LABELS[importSource];
  const [discovery, setDiscovery] = useState<ClaudeCodeSessionDiscovery | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [preview, setPreview] = useState<ClaudeCodeSessionPreview | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [results, setResults] = useState<ClaudeCodeSessionApplyResult["results"]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stagedToken = useRef<string | null>(null);
  const target = workspacePath
    ? { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) }
    : null;

  const releaseStaged = () => {
    const token = stagedToken.current;
    stagedToken.current = null;
    if (token && port && target)
      void port.releaseClaudeCodeSessionImport({ ...target, token }).catch(() => undefined);
  };
  useEffect(
    () => () => {
      const token = stagedToken.current;
      if (token && port && target)
        void port.releaseClaudeCodeSessionImport({ ...target, token }).catch(() => undefined);
    },
    // Release only on unmount; the refs above hold the live token.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };

  const discover = () =>
    run(async () => {
      if (!port || !target) return;
      releaseStaged();
      setPreview(null);
      setConfirmed(false);
      setResults([]);
      const found = await port.discoverClaudeCodeSessions({ ...target, source: importSource });
      setDiscovery(found);
      setSelected(new Set(found.sessions.map((session) => session.path)));
    });

  const stage = () =>
    run(async () => {
      if (!port || !target || selected.size === 0) return;
      releaseStaged();
      setConfirmed(false);
      setResults([]);
      const next = await port.stageClaudeCodeSessionImport({
        ...target,
        paths: [...selected],
        source: importSource,
      });
      stagedToken.current = next.token;
      setPreview(next);
    });

  const readyKeys = (preview?.files ?? [])
    .filter((file) => file.bundleCount > 0 && file.dedupeKey)
    .map((file) => file.dedupeKey!);
  const apply = () =>
    run(async () => {
      if (!port || !target || !preview || !confirmed || readyKeys.length === 0) return;
      const result = await port.applyClaudeCodeSessionImport({
        ...target,
        token: preview.token,
        dedupeKeys: readyKeys,
      });
      setResults(result.results);
    });

  const clear = () => {
    releaseStaged();
    setPreview(null);
    setConfirmed(false);
    setResults([]);
  };

  const chooseSource = (next: ConversationImportSourceId) => {
    if (busy || next === importSource) return;
    clear();
    setDiscovery(null);
    setSelected(new Set());
    setError(null);
    setImportSource(next);
  };

  return (
    <Card className="border border-border bg-card py-0 shadow-none">
      <CardHeader className="border-b border-border py-4">
        <CardTitle>Import conversations</CardTitle>
        <CardDescription>
          Find Claude Code, Codex or ZCode sessions on this machine, preview each file, and
          import only what you confirm. Imported messages are a record: nothing in them runs, no
          setting comes from a file, and the source files are never changed. Other tools are not
          supported.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 px-4 py-4" data-testid="conversation-import-wizard">
        {!workspacePath ? (
          <p className="text-ui-base text-foreground-subtle" data-testid="conversation-import-no-project">
            Open a local project first: imported sessions become tasks in that project.
          </p>
        ) : !port ? (
          <p className="text-ui-base text-foreground-subtle" data-testid="conversation-import-unsupported">
            This Host does not support conversation import.
          </p>
        ) : (
          <>
            <ConversationImportSourcePicker
              value={importSource}
              disabled={busy}
              onChange={chooseSource}
            />
            <div className="flex gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void discover()}
                data-testid="conversation-import-discover"
              >
                Find {sourceLabel} sessions
              </Button>
              {preview ? (
                <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={clear}>
                  Clear preview
                </Button>
              ) : null}
            </div>
            {discovery ? (
              <div className="space-y-2" data-testid="conversation-import-discovery">
                <p className="text-ui-base">
                  {discovery.sessions.length} session file{discovery.sessions.length === 1 ? "" : "s"}{" "}
                  found
                  {discovery.missingRoots.length
                    ? ` · ${discovery.missingRoots.length} folder(s) not present`
                    : ""}
                  {discovery.unsupportedFiles
                    ? ` · ${discovery.unsupportedFiles} compressed file(s) not supported`
                    : ""}
                </p>
                <div className="max-h-64 overflow-y-auto rounded-md border border-border p-2">
                  {discovery.sessions.map((session) => (
                    <label
                      key={session.path}
                      className="flex items-start gap-2 border-b border-border py-2 last:border-b-0"
                      data-testid="conversation-import-session"
                    >
                      <input
                        type="checkbox"
                        checked={selected.has(session.path)}
                        disabled={busy}
                        aria-label={`Stage ${session.fileName}`}
                        data-testid={`conversation-import-select-${session.fileName}`}
                        onChange={(event) =>
                          setSelected((previous) => {
                            const next = new Set(previous);
                            if (event.target.checked) next.add(session.path);
                            else next.delete(session.path);
                            return next;
                          })
                        }
                      />
                      <span className="min-w-0 text-ui-base">
                        <span className="font-medium text-foreground">{session.fileName}</span>{" "}
                        <span className="text-foreground-subtle">
                          {session.projectSlug ? `${session.projectSlug} · ` : ""}
                          {formatBytes(session.sizeBytes)} ·{" "}
                          {new Date(session.mtimeMs).toLocaleDateString()}
                        </span>
                      </span>
                    </label>
                  ))}
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy || selected.size === 0}
                  onClick={() => void stage()}
                  data-testid="conversation-import-stage"
                >
                  Preview selected ({selected.size})
                </Button>
              </div>
            ) : null}
            {preview ? (
              <div className="space-y-2" data-testid="conversation-import-preview">
                <p className="text-ui-base">
                  {preview.bundlesReady} of {preview.files.length} file(s) ready to import.
                  Previewing imported nothing.
                </p>
                {preview.moreSessions ? (
                  <p className="text-ui-base text-foreground-subtle" data-testid="conversation-import-more">
                    {preview.moreSessions} older session(s) in the ZCode database are not in this
                    preview. Import these, then preview again for the rest.
                  </p>
                ) : null}
                {preview.files.map((file) => {
                  const result = results.find((item) => item.dedupeKey === file.dedupeKey);
                  return (
                    <div
                      key={file.path}
                      className="rounded-md border border-border bg-card p-3 text-ui-base"
                      data-testid={`conversation-import-file-${file.fileName}`}
                    >
                      <p className="font-medium text-foreground">{file.fileName}</p>
                      <p className="text-foreground-subtle">
                        Bundles ready: {file.bundleCount}
                        {file.entries !== undefined ? ` · ${file.entries} entries` : ""}
                        {file.title ? ` · ${file.title}` : ""}
                      </p>
                      {file.redactions !== undefined ? (
                        <p className="text-foreground-subtle">
                          Values redacted (keys, tokens, home-folder paths): {file.redactions}
                        </p>
                      ) : null}
                      <p className="text-foreground-subtle">
                        Source file unchanged: {file.sourceByteIdentical ? "yes" : "no"}
                      </p>
                      {file.warnings.map((warning) => (
                        <p key={warning} className="text-warning">
                          {warning}
                        </p>
                      ))}
                      {file.skipped ? (
                        <p className="text-foreground-subtle" data-testid="conversation-import-skipped">
                          {file.skippedReason ?? "Already imported; skipped."}
                        </p>
                      ) : null}
                      {file.refusal ? (
                        <p className="text-destructive" data-testid="conversation-import-refusal">
                          Refused: {file.refusal}
                        </p>
                      ) : null}
                      {result?.error ? <p className="text-destructive">{result.error}</p> : null}
                      {result?.taskId ? (
                        <div className="flex items-center gap-2" data-testid="conversation-import-created">
                          <span>Imported. Nothing was run.</span>
                          {onOpenTask ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={busy}
                              data-testid="conversation-import-open-task"
                              onClick={() => onOpenTask(result.taskId!)}
                            >
                              Open task
                            </Button>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
                <label className="flex items-start gap-2 text-ui-base">
                  <input
                    type="checkbox"
                    checked={confirmed}
                    disabled={busy || readyKeys.length === 0}
                    onChange={(event) => setConfirmed(event.target.checked)}
                    data-testid="conversation-import-confirm"
                  />
                  <span>
                    Import the {readyKeys.length} ready session(s) above as new tasks in this
                    project. Nothing imports until I confirm.
                  </span>
                </label>
                <Button
                  type="button"
                  size="sm"
                  disabled={busy || !confirmed || readyKeys.length === 0}
                  onClick={() => void apply()}
                  data-testid="conversation-import-apply"
                >
                  Import confirmed sessions
                </Button>
              </div>
            ) : null}
            {error ? (
              <p className="text-ui-base text-destructive" data-testid="conversation-import-error">
                {error}
              </p>
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}

/** Settings wrapper: resolves the workspace's real task service as the wizard port. */
export function ConversationImportWizardSection({
  workspacePath,
  workspaceIdentity,
  defaultSource,
  onOpenTask,
}: {
  workspacePath: string | null;
  workspaceIdentity?: string;
  defaultSource?: ConversationImportSourceId;
  /** Renders each result's Open task action (Settings closes and selects the task). */
  onOpenTask?: (taskId: string) => void;
}) {
  const service = useOrvletTaskService(
    workspacePath ?? undefined,
    undefined,
    workspaceIdentity,
  );
  const port: ConversationImportPort | null =
    service?.discoverClaudeCodeSessions &&
    service.stageClaudeCodeSessionImport &&
    service.applyClaudeCodeSessionImport &&
    service.releaseClaudeCodeSessionImport
      ? {
          discoverClaudeCodeSessions: (params) => service.discoverClaudeCodeSessions!(params),
          stageClaudeCodeSessionImport: (params) => service.stageClaudeCodeSessionImport!(params),
          applyClaudeCodeSessionImport: (params) => service.applyClaudeCodeSessionImport!(params),
          releaseClaudeCodeSessionImport: (params) =>
            service.releaseClaudeCodeSessionImport!(params),
        }
      : null;
  return (
    <ConversationImportWizard
      port={port}
      workspacePath={workspacePath}
      {...(workspaceIdentity ? { workspaceIdentity } : {})}
      {...(defaultSource ? { defaultSource } : {})}
      {...(onOpenTask ? { onOpenTask } : {})}
    />
  );
}
