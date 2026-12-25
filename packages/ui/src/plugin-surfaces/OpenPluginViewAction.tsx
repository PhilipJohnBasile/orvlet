// "Open in <view>" on a finished tool row whose tool a plugin view shows (specs/plugin-surfaces.md).
// Nothing opens automatically.
import { PuzzleIcon } from "lucide-react";
import { pluginViewsForTool, redactPluginViewData } from "@orvlet/shared/plugin-surfaces";
import { Button } from "@/components/ui/button.js";
import { useArtifactOpener } from "@/artifacts/ArtifactOpenerContext.js";
import { pluginSurfaceWorkspace, usePluginSurfaces } from "./usePluginSurfaces.js";

export function OpenPluginViewAction(props: {
  toolName: string;
  toolCallId: string;
  input: unknown;
  output: unknown;
  failed: boolean;
  finished: boolean;
}) {
  const opener = useArtifactOpener();
  const surfaces = usePluginSurfaces(props.finished ? pluginSurfaceWorkspace(opener) : null);
  const views = pluginViewsForTool(surfaces, props.toolName);
  if (!opener?.available || opener.remote || !props.finished || views.length === 0) return null;
  // The view gets this call's data with secrets removed (specs/plugin-surfaces.md, "Interface").
  const data = redactPluginViewData(
    typeof props.input === "object" && props.input !== null && !Array.isArray(props.input)
      ? (props.input as Record<string, unknown>)
      : {},
    typeof props.output === "string" ? props.output.slice(0, 64 * 1024) : undefined,
  );
  return (
    <div className="flex flex-wrap gap-1 pb-1 pl-6">
      {views.slice(0, 3).map((view) => (
        <Button
          key={`${view.pluginId}:${view.id}`}
          size="xs"
          variant="ghost"
          data-testid="open-plugin-view"
          onClick={() =>
            opener.open({
              kind: "plugin-surface",
              pluginId: view.pluginId,
              pluginName: view.pluginName,
              surfaceKind: "view",
              surfaceId: view.id,
              title: view.title,
              toolCallId: props.toolCallId,
              toolInput: data.input,
              ...(data.resultText !== undefined ? { toolResultText: data.resultText } : {}),
              ...(props.failed ? { toolFailed: true } : {}),
            })
          }
        >
          <PuzzleIcon className="size-3.5" />
          Open in {view.title}
        </Button>
      ))}
    </div>
  );
}
