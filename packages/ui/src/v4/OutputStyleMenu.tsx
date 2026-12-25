// Task menu → Output style (specs/personalization.md, "Output styles"): the task's own style or the
// default. The Local Host stores the choice and tells the task's open runtime.
import { useCallback, useEffect, useMemo, useState } from "react";
import { BookmarkPlusIcon, PaletteIcon } from "lucide-react";
import type { OutputStyleSummary } from "@orvlet/services";
import { STUDY_OUTPUT_STYLE_ID } from "@orvlet/shared/learning";
import {
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { errorText } from "@/project-authoring/projectAuthoringRequests.js";

const FOLLOW_DEFAULT = "__default__";

export function OutputStyleSubMenu({
  taskId,
  workspacePath,
  workspaceIdentity,
}: {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
}) {
  const services = useOptionalBaseWorkspaceServices();
  const service = services?.outputStyleService ?? null;
  const learning = services?.learningService ?? null;
  const [styles, setStyles] = useState<OutputStyleSummary[]>([]);
  const [own, setOwn] = useState<string | null>(null);
  const [effective, setEffective] = useState("default");
  // False until this task's stored style has been read: "default" above is only a placeholder.
  const [loaded, setLoaded] = useState(false);
  const ref = useMemo(
    () => ({ taskId, workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) }),
    [taskId, workspaceIdentity, workspacePath],
  );

  const load = useCallback(
    async (isCurrent: () => boolean) => {
      if (!service) return;
      try {
        const [list, current] = await Promise.all([service.listOutputStyles(), service.getTaskOutputStyle(ref)]);
        // A reply for a task this menu no longer shows must not overwrite the current task's style.
        if (!isCurrent()) return;
        setStyles(list.styles);
        setOwn(current.styleId);
        setEffective(current.effectiveStyleId);
        setLoaded(true);
      } catch (error) {
        logger.warn("[output-style] could not read the task's style", { error });
      }
    },
    [ref, service],
  );

  useEffect(() => {
    let current = true;
    setLoaded(false);
    void load(() => current);
    return () => {
      current = false;
    };
  }, [load]);

  if (!service) return null;
  const label = styles.find((style) => style.id === effective)?.name ?? "Default";

  const choose = async (value: string) => {
    try {
      const result = await service.setTaskOutputStyle({ ...ref, styleId: value === FOLLOW_DEFAULT ? null : value });
      setOwn(result.styleId);
      setEffective(result.effectiveStyleId);
      const name = styles.find((style) => style.id === result.effectiveStyleId)?.name ?? result.effectiveStyleId;
      toast(
        result.appliedToOpenTask
          ? `This task now uses the ${name} style from its next turn.`
          : `This task will use the ${name} style when it continues.`,
      );
    } catch (error) {
      toast(`Could not change the output style: ${errorText(error)}`, { variant: "warning" });
    }
  };

  // specs/guided-study.md "Memory from the latest message": only on the learner's click.
  const rememberLatest = async () => {
    if (!learning) return;
    try {
      const result = await learning.rememberLatestUtterance(ref);
      toast(
        result.appliedToOpenTasks > 0
          ? "Your last message is saved as a study correction. Open Study tasks use it from the next turn."
          : "Your last message is saved as a study correction.",
      );
    } catch (error) {
      toast(`Could not remember your last message: ${errorText(error)}`, { variant: "warning" });
    }
  };

  return (
    <>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger
          data-testid="task-menu-output-style"
          data-output-style={effective}
          data-output-style-loaded={loaded ? "true" : "false"}
        >
          <PaletteIcon className="size-4" aria-hidden="true" />
          <span className="flex-1">Output style</span>
          <span className="text-ui-sm text-foreground-subtle">{label}</span>
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="w-64">
          <DropdownMenuRadioGroup value={own ?? FOLLOW_DEFAULT} onValueChange={(value) => void choose(value)}>
            <DropdownMenuRadioItem value={FOLLOW_DEFAULT} className="flex-col items-start">
              <span className="text-ui-base">Use the default</span>
              <span className="text-ui-sm text-foreground-subtle">Settings → Personalization</span>
            </DropdownMenuRadioItem>
            {styles.map((style) => (
              <DropdownMenuRadioItem key={style.id} value={style.id} className="flex-col items-start" data-testid={`task-output-style-${style.id}`}>
                <span className="text-ui-base">{style.name}</span>
                {style.description ? <span className="text-ui-sm text-foreground-subtle">{style.description}</span> : null}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      {effective === STUDY_OUTPUT_STYLE_ID && learning ? (
        <DropdownMenuItem data-testid="task-menu-study-remember-latest" onSelect={() => void rememberLatest()}>
          <BookmarkPlusIcon className="size-4" aria-hidden="true" />
          <span className="flex-1">Remember my last message</span>
        </DropdownMenuItem>
      ) : null}
    </>
  );
}
