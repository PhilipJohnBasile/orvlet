import { useCallback, useLayoutEffect, useMemo, useState } from "react";
import {
  designImplementationSelectionSchema,
  matchesDesignImplementationScope,
  type DesignImplementationSelection,
  type DesignImplementationScope,
} from "@orvlet/shared/design-canvas";

export const DESIGN_IMPLEMENTATION_CHOOSE_EVENT = "orvlet:choose-design-implementation";

/** The ordinary composer is the only owner of its pending selection. No broadcast or second queue. */
export function useDesignImplementationSelection(
  target: Omit<DesignImplementationScope, "taskId"> & { taskId: string | null },
  enabled: boolean,
  owner?: object | null,
) {
  const scope = useMemo(
    () => ({ ...target }),
    [owner, target.taskId, target.workspacePath, target.workspaceIdentity, target.remoteSessionId],
  );
  const [pending, setPending] = useState<{
    scope: typeof scope;
    selection: DesignImplementationSelection;
  } | null>(null);
  const selection = pending?.scope === scope ? pending.selection : null;
  useLayoutEffect(() => {
    if (!enabled || !scope.taskId) return;
    const choose = (event: Event) => {
      if (!(event instanceof CustomEvent) || !event.cancelable || event.defaultPrevented) return;
      const parsed = designImplementationSelectionSchema.safeParse(event.detail);
      if (
        !parsed.success ||
        !matchesDesignImplementationScope(parsed.data, { ...scope, taskId: scope.taskId! })
      )
        return;
      event.preventDefault();
      setPending({ scope, selection: parsed.data });
    };
    window.addEventListener(DESIGN_IMPLEMENTATION_CHOOSE_EVENT, choose);
    return () => window.removeEventListener(DESIGN_IMPLEMENTATION_CHOOSE_EVENT, choose);
  }, [enabled, scope]);
  const remove = useCallback(
    (submitted?: DesignImplementationSelection) => {
      setPending((current) =>
        current?.scope === scope && (!submitted || current.selection === submitted)
          ? null
          : current,
      );
    },
    [scope],
  );
  return { selection, remove };
}
