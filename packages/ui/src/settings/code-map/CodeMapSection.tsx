// Settings → Code map (specs/code-map.md, "Interface"): status, build/refresh, freshness, embeddings,
// deletion and a preview of the active project's code map. The Local Host owns the index and its
// jobs; this page holds only the last status it read.
import { SettingsNoProjectNotice } from "@/settings/SettingsNoProjectNotice.js";
import { useMemo, useState } from "react";
import type { CodeMapFreshness, CodeMapStatusView, CodeMapWorkspaceRef } from "@orvlet/shared";
import type { ICodeMapService } from "@orvlet/services";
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
import { toast } from "@/components/ui/toast.js";
import { CodeMapPreview } from "@/settings/code-map/CodeMapPreview.js";
import { codeMapErrorText, useCodeMapStatus } from "@/settings/code-map/useCodeMapStatus.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";

const LANGUAGE_LABELS: Record<string, string> = {
  typescript: "TypeScript",
  tsx: "TSX",
  javascript: "JavaScript",
  python: "Python",
  rust: "Rust",
  java: "Java",
};

function stateText(status: CodeMapStatusView): string {
  switch (status.state) {
    case "queued":
      return "Waiting to build…";
    case "building":
      return status.progress
        ? `Building: ${status.progress.processedFiles.toLocaleString("en-US")} of ${status.progress.totalFiles.toLocaleString("en-US")} files…`
        : "Building…";
    case "failed":
      return `Failed: ${status.error ?? "unknown error"}`;
    case "built":
      return status.indexedAt ? `Built ${new Date(status.indexedAt).toLocaleString("en-US")}` : "Built";
    default:
      return "Not built";
  }
}

function countsText(status: CodeMapStatusView): string {
  const languages = Object.entries(status.languages)
    .map(([language, count]) => `${LANGUAGE_LABELS[language] ?? language} ${count.toLocaleString("en-US")}`)
    .join(", ");
  return (
    `${status.fileCount.toLocaleString("en-US")} files (${languages || "none"}), ` +
    `${status.definitionCount.toLocaleString("en-US")} definitions, ${status.chunkCount.toLocaleString("en-US")} search passages`
  );
}

function freshnessText(freshness: CodeMapFreshness): string {
  const { added, changed, removed } = freshness;
  if (added + changed + removed === 0) return "Up to date with the project files.";
  return `${added} added, ${changed} changed and ${removed} removed files since the last build.`;
}

function EmbeddingsRow({
  service,
  workspace,
  status,
  run,
  busy,
}: {
  service: ICodeMapService;
  workspace: CodeMapWorkspaceRef;
  status: CodeMapStatusView;
  run: (operation: () => Promise<unknown>, failure: string) => Promise<void>;
  busy: boolean;
}) {
  const embedding = status.embedding;
  const description = !embedding.configured
    ? "No embeddings provider. Choose one in Settings → Knowledge to add semantic ranking to code search."
    : `${embedding.currentVectors.toLocaleString("en-US")} of ${status.chunkCount.toLocaleString("en-US")} passages have embeddings of ${embedding.identity}. ` +
      "Building embeddings sends this project's code passages to that provider; refreshes never do.";
  return (
    <>
      <SettingsRow
        label="Embeddings"
        description={description}
        control={
          <Button
            type="button"
            variant="outline"
            disabled={busy || !embedding.configured || status.state === "building" || status.state === "queued"}
            onClick={() => void run(() => service.buildEmbeddings({ workspace }), "Could not build embeddings")}
          >
            Build embeddings
          </Button>
        }
      />
      {embedding.error ? (
        <div className="px-4 pb-3 text-ui-sm text-destructive">Embeddings failed: {embedding.error}</div>
      ) : null}
    </>
  );
}

export function CodeMapSection({
  workspacePath,
  workspaceIdentity,
  workspacePurpose,
}: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
  workspacePurpose?: "project" | "conversation";
}) {
  const workspace = useMemo<CodeMapWorkspaceRef | null>(
    () =>
      workspacePath && workspacePurpose !== "conversation"
        ? { workspacePath, ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}) }
        : null,
    [workspaceIdentity, workspacePath, workspacePurpose],
  );
  const { service, status, error } = useCodeMapStatus(workspace);
  const [busy, setBusy] = useState(false);
  const [freshness, setFreshness] = useState<{ key: string; value: CodeMapFreshness } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [showSkipped, setShowSkipped] = useState(false);

  if (!service) {
    return <div className="text-ui-base text-foreground-subtle">The code map is not available on this host.</div>;
  }

  const run = async (operation: () => Promise<unknown>, failure: string) => {
    setBusy(true);
    try {
      await operation();
    } catch (runError) {
      toast(`${failure}: ${codeMapErrorText(runError)}`, { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  const intro = (
    <p className="text-ui-base leading-6 text-foreground-subtle">
      The code map indexes this project’s TypeScript, JavaScript, Python, Rust and Java files with Tree-sitter on this Mac. The
      agent’s CodeMap tool uses it for a ranked repository map, symbol lookup, scope slices, dependencies, an
      architecture diagram and code search. The index stays in Orvlet’s data folder; files that may contain secrets
      and files your .gitignore excludes are never indexed.
    </p>
  );

  if (!workspace) {
    return (
      <div className="space-y-6" data-testid="settings-code-map">
        {intro}
        <SettingsNoProjectNotice>Open a project folder to build its code map.</SettingsNoProjectNotice>
      </div>
    );
  }
  if (status && !status.supported) {
    return (
      <div className="space-y-6" data-testid="settings-code-map">
        {intro}
        <div className="text-ui-base text-foreground-subtle">{status.unsupportedReason}</div>
      </div>
    );
  }

  const working = status?.state === "building" || status?.state === "queued";
  const built = status?.state === "built" || (status?.fileCount ?? 0) > 0;
  const freshnessKey = `${status?.workspaceKey ?? ""}:${status?.indexedAt ?? 0}`;

  return (
    <div className="space-y-8" data-testid="settings-code-map">
      {intro}
      {error ? <div className="text-ui-base text-destructive">{error}</div> : null}
      {status ? (
        <SettingsGroupCard>
          <SettingsRow
            label={stateText(status)}
            description={built ? countsText(status) : "Build the code map to let the agent navigate this project by structure."}
            control={
              <Button
                type="button"
                disabled={busy || working}
                onClick={() => void run(() => service.build({ workspace }), "Could not build the code map")}
              >
                {built ? "Refresh" : "Build code map"}
              </Button>
            }
          />
          {status.limitReached ? (
            <div className="px-4 pb-3 text-ui-sm text-foreground-subtle">
              The project is larger than the code map limits; some files or passages were left out.
            </div>
          ) : null}
          {built ? (
            <SettingsRow
              label="Freshness"
              description={
                freshness?.key === freshnessKey
                  ? freshnessText(freshness.value)
                  : "Compares file sizes and modification times with the last build. Nothing is read."
              }
              control={
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy || working}
                  onClick={() =>
                    void run(async () => setFreshness({ key: freshnessKey, value: await service.checkFreshness({ workspace }) }), "Could not check freshness")
                  }
                >
                  Check freshness
                </Button>
              }
            />
          ) : null}
          {built ? <EmbeddingsRow service={service} workspace={workspace} status={status} run={run} busy={busy} /> : null}
          {status.skippedCount > 0 ? (
            <div className="px-4 pb-3">
              <Button type="button" variant="ghost" size="sm" onClick={() => setShowSkipped((value) => !value)}>
                {showSkipped ? "Hide" : "Show"} {status.skippedCount.toLocaleString("en-US")} skipped files
              </Button>
              {showSkipped ? (
                <ul className="mt-2 max-h-48 space-y-1 overflow-auto text-ui-sm text-foreground-subtle">
                  {status.skipped.map((entry) => (
                    <li key={entry.path} className="break-all">
                      {entry.path}: {entry.reason}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
          {built ? (
            <SettingsRow
              label="Delete code map"
              description="Removes the index from Orvlet’s data folder. The project’s files are not touched."
              control={
                <Button type="button" variant="outline" disabled={busy} onClick={() => setConfirmDelete(true)}>
                  Delete
                </Button>
              }
            />
          ) : null}
        </SettingsGroupCard>
      ) : null}

      {built && status ? (
        <div className="min-w-0 space-y-3">
          <h3 className="text-ui-lg font-semibold text-foreground">Preview</h3>
          <SettingsGroupCard>
            <CodeMapPreview service={service} workspace={workspace} revision={status.indexedAt} />
          </SettingsGroupCard>
        </div>
      ) : null}

      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this project’s code map?</AlertDialogTitle>
            <AlertDialogDescription>
              The index and its embeddings are removed from Orvlet’s data folder. Your files are not touched; you can build
              the code map again at any time.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              onClick={(event) => {
                event.preventDefault();
                void run(() => service.deleteIndex({ workspace }), "Could not delete the code map").then(() => setConfirmDelete(false));
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
