import { useEffect, useRef, useState } from "react";
import {
  knowledgeInspectionResponseSchema,
  type KnowledgeInspectionRequest,
  type KnowledgeInspectionResponse,
  type KnowledgeWorkspaceRef,
} from "@orvlet/shared";
import type { IKnowledgeService } from "@orvlet/services";
import { errorText } from "./useKnowledgeCollections.js";

type Page = Pick<
  KnowledgeInspectionRequest,
  "filePath" | "offset" | "filter" | "revision" | "view"
>;

/** The Host owns snapshots; this hook holds one page and discards every superseded request. */
export function useKnowledgeInspection(
  service: IKnowledgeService,
  collectionId: string,
  workspace: KnowledgeWorkspaceRef | null,
) {
  const [page, setPage] = useState<Page>({ offset: 0 });
  const [reply, setReply] = useState<KnowledgeInspectionResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const epoch = useRef(0);
  const revision = useRef<string | undefined>(undefined);

  useEffect(() => {
    const requestEpoch = ++epoch.current;
    setBusy(true);
    setReply(null);
    setError(null);
    void service
      .inspect({ workspace, collectionId, ...page })
      .then((result) => {
        if (requestEpoch !== epoch.current) return;
        const checked = knowledgeInspectionResponseSchema.parse(result);
        if (
          checked.status === "files" ||
          checked.status === "chunks" ||
          checked.status === "relationships"
        )
          revision.current = checked.revision;
        setReply(checked);
      })
      .catch((failure: unknown) => {
        if (requestEpoch === epoch.current) setError(errorText(failure));
      })
      .finally(() => {
        if (requestEpoch === epoch.current) setBusy(false);
      });
    return () => {
      epoch.current += 1;
    };
  }, [collectionId, page, service, workspace]);

  useEffect(() => {
    const subscription = service.onDidChangeCollections((event) => {
      if (event.collectionId && event.collectionId !== collectionId) return;
      epoch.current += 1;
      setBusy(false);
      setError(null);
      setReply({ status: "stale" });
    });
    return () => subscription.dispose();
  }, [collectionId, service]);

  const navigate = (next: Page) => {
    epoch.current += 1;
    setReply(null);
    setPage({ ...next, revision: revision.current });
  };
  const refresh = () => {
    epoch.current += 1;
    revision.current = undefined;
    setReply(null);
    setPage({ offset: 0, view: page.view });
  };
  return { page, reply, error, busy, navigate, refresh };
}
