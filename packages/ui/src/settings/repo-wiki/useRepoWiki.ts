// Settings → Repository wiki (specs/repo-wiki.md, "WikiSurface UI"): reads the Local Host's status
// and stored document for one workspace and sends its explicit generate/cancel/delete commands.
// The Host owns the job and storage; this hook keeps only the last views it read. There is no
// polling, watcher or startup build — a read happens when the surface mounts (status never
// walks or builds) and when the user acts.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  RepoWikiDocumentView,
  RepoWikiGenerateRequest,
  RepoWikiStaleView,
  RepoWikiStatusView,
  RepoWikiWorkspaceRef,
} from "@orvlet/shared/repo-wiki-host";
import { useOptionalServices } from "@/hooks/useServices.js";

/** This run's optional prose model and language (specs/repo-wiki.md, "Per-run model and language"). */
export type RepoWikiRunChoice = Pick<RepoWikiGenerateRequest, "model" | "language">;

export function repoWikiErrorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // RPC errors can carry a "Error: " prefix from the remote side.
  return message.replace(/^Error:\s*/u, "");
}

/** The identity that keys one workspace's wiki: the trimmed identity, never the path alone for remote. */
export function repoWikiWorkspaceKey(ref: RepoWikiWorkspaceRef): string {
  return ref.workspaceIdentity?.trim() || ref.workspacePath;
}

export function repoWikiWorkspaceRef(
  workspacePath: string,
  workspaceIdentity?: string | null,
): RepoWikiWorkspaceRef {
  const identity = workspaceIdentity?.trim();
  return { workspacePath, ...(identity ? { workspaceIdentity: identity } : {}) };
}

interface RepoWikiSnapshot {
  key: string;
  status: RepoWikiStatusView | null;
  document: RepoWikiDocumentView | null;
  error: string | null;
}

export function useRepoWiki(workspace: RepoWikiWorkspaceRef | null) {
  const service = useOptionalServices()?.repoWikiService ?? null;
  const ref = useMemo(
    () => (workspace ? repoWikiWorkspaceRef(workspace.workspacePath, workspace.workspaceIdentity) : null),
    [workspace],
  );
  const key = ref ? repoWikiWorkspaceKey(ref) : null;
  const [snapshot, setSnapshot] = useState<RepoWikiSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState<RepoWikiStaleView | null>(null);
  const epoch = useRef(0);

  const reload = useCallback(async (): Promise<void> => {
    const current = ++epoch.current;
    if (!service || !ref || !key) return;
    try {
      const status = await service.status(ref);
      const document = status.exists ? await service.getWiki(ref) : null;
      // A late answer for a previous workspace is dropped.
      if (current !== epoch.current) return;
      setSnapshot({ key, status, document, error: null });
    } catch (loadError) {
      if (current === epoch.current)
        setSnapshot({ key, status: null, document: null, error: repoWikiErrorText(loadError) });
    }
  }, [key, ref, service]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const run = useCallback(
    async (operation: "generate" | "cancel" | "deleteWiki", choice?: RepoWikiRunChoice): Promise<void> => {
      if (!service || !ref || !key) return;
      const current = ++epoch.current;
      setBusy(true);
      try {
        const status =
          operation === "generate"
            ? await service.generate({
                ...ref,
                ...(choice?.model ? { model: choice.model } : {}),
                ...(choice?.language ? { language: choice.language } : {}),
              })
            : await service[operation](ref);
        // Any job or delete makes the last staleness check obsolete.
        setStale(null);
        const document = status.exists ? await service.getWiki(ref) : null;
        if (current !== epoch.current) return;
        setSnapshot({ key, status, document, error: null });
      } catch (runError) {
        if (current === epoch.current)
          setSnapshot((previous) => ({
            key,
            status: previous?.key === key ? previous.status : null,
            document: previous?.key === key ? previous.document : null,
            error: repoWikiErrorText(runError),
          }));
      } finally {
        setBusy(false);
      }
    },
    [key, ref, service],
  );

  const current = snapshot?.key === key ? snapshot : null;
  return {
    service,
    key,
    busy,
    status: current?.status ?? null,
    document: current?.document ?? null,
    error: current?.error ?? null,
    reload,
    stale: stale?.workspaceKey === key ? stale : null,
    // Explicit, read-only: walks and plans on the Host; nothing is built or sent to a model.
    checkStale: useCallback(async (): Promise<void> => {
      if (!service || !ref || !key) return;
      setBusy(true);
      try {
        const view = await service.checkStale(ref);
        setStale(view);
        setSnapshot((previous) => (previous?.key === key ? { ...previous, error: null } : previous));
      } catch (checkError) {
        setSnapshot((previous) => ({
          key,
          status: previous?.key === key ? previous.status : null,
          document: previous?.key === key ? previous.document : null,
          error: repoWikiErrorText(checkError),
        }));
      } finally {
        setBusy(false);
      }
    }, [key, ref, service]),
    generate: useCallback((choice?: RepoWikiRunChoice) => run("generate", choice), [run]),
    cancel: useCallback(() => run("cancel"), [run]),
    deleteWiki: useCallback(() => run("deleteWiki"), [run]),
  };
}
