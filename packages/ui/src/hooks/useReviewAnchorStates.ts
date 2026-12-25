// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Where each line-anchored review comment's quoted text is now (specs/review-feedback.md,
// "Re-anchoring"). Reads the workspace files through the workspace's own file service; a file that
// cannot be read keeps its comments anchored as stored.
import { useEffect, useMemo, useState } from "react";
import { isReanchorableAnchor, resolveReviewAnchor, type ReviewAnchorResolution, type ReviewComment } from "@orvlet/shared";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { resolvePermissionEditPath } from "@/lib/permissionEditDiff.js";

const MAX_BYTES = 512 * 1024;

export function useReviewAnchorStates(
  comments: readonly ReviewComment[],
  workspacePath: string,
  workspaceIdentity?: string,
  remoteSessionId?: string,
): ReadonlyMap<string, ReviewAnchorResolution> {
  const { fileService } = useWorkspaceServices(workspacePath, remoteSessionId, workspaceIdentity);
  // The files are read again when the window regains focus: they usually change while the agent or an editor works.
  const [focusTick, setFocusTick] = useState(0);
  useEffect(() => {
    const onFocus = () => setFocusTick((tick) => tick + 1);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);
  const [contents, setContents] = useState<ReadonlyMap<string, string>>(new Map());
  const paths = useMemo(() => {
    const unique = new Set<string>();
    for (const comment of comments) {
      if (isReanchorableAnchor(comment.anchor)) unique.add(comment.anchor.path);
    }
    return [...unique].sort();
  }, [comments]);
  const pathKey = paths.join("\u0000");

  useEffect(() => {
    let disposed = false;
    void Promise.all(
      paths.map(async (path) => {
        try {
          const result = await fileService.readTextFile({
            path: resolvePermissionEditPath(path, workspacePath),
            offset: 0,
            length: MAX_BYTES,
          });
          return result.isBinary || result.truncated ? null : ([path, result.content] as const);
        } catch {
          return null;
        }
      }),
    ).then((entries) => {
      if (!disposed) setContents(new Map(entries.filter((entry): entry is readonly [string, string] => entry !== null)));
    });
    return () => {
      disposed = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- paths is derived from pathKey
  }, [fileService, workspacePath, pathKey, focusTick]);

  return useMemo(() => {
    const states = new Map<string, ReviewAnchorResolution>();
    for (const comment of comments) {
      if (!isReanchorableAnchor(comment.anchor)) continue;
      const content = contents.get(comment.anchor.path);
      if (content !== undefined) states.set(comment.id, resolveReviewAnchor(comment.anchor, content));
    }
    return states;
  }, [comments, contents]);
}
