// "New output" menu on the design canvas (specs/design-mode.md, row 2895): creates a starter file for an output kind and sends the
// agent that kind's quality bar.
import { useState } from "react";
import { SparklesIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import type { ArtifactSidePaneTab } from "@/artifacts/artifactSidePaneTab.js";
import { useReviewComments } from "@/hooks/useReviewComments.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import {
  DESIGN_OUTPUT_LABELS,
  OUTPUT_KINDS,
  SOCIAL_PRESETS,
  buildDesignOutputRequest,
  documentKindFor,
  experimentalStarter,
  isExperimentalOutput,
  socialPreset,
  type DesignOutputKind,
} from "./designOutputs.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

export function DesignOutputsMenu({
  tab,
  create,
  disabled,
}: {
  tab: ArtifactSidePaneTab;
  /** Creates the starter file; resolves to its project-relative path, or null when it failed. */
  create: (kind: ReturnType<typeof documentKindFor>, output: DesignOutputKind, socialId?: string) => Promise<string | null>;
  disabled: boolean;
}) {
  const resolution = useWorkspaceServicesResolution(tab.workspacePath, tab.remoteSessionId ?? null, tab.workspaceIdentity ?? null);
  const remoteSessionId = resolution.remoteSessionId ?? tab.remoteSessionId;
  const files = resolution.services.fileService;
  const comments = useReviewComments({
    taskId: tab.taskId,
    workspacePath: tab.workspacePath,
    ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
    ...(remoteSessionId ? { remoteSessionId } : {}),
  });
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<DesignOutputKind>("wireframe");
  const [socialId, setSocialId] = useState(SOCIAL_PRESETS[0]!.id);
  const [brief, setBrief] = useState("");
  const [busy, setBusy] = useState(false);

  const start = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const relative = await create(documentKindFor(kind), kind, socialId);
      if (!relative) return;
      const starter = experimentalStarter(kind);
      if (starter) {
        const root = tab.workspacePath.replace(/[\\/]$/u, "");
        const path = `${root}/${relative}`;
        const read = await files?.readWorkspaceTextFile({ workspaceRoot: tab.workspacePath, path });
        if (read && read.status === "ok") {
          const written = await files.writeWorkspaceTextFile({ workspaceRoot: tab.workspacePath, path, content: starter, expectedSha256: read.version.sha256 });
          if (written.status !== "saved") toast("The experimental starter could not be written; the empty prototype stays.", { variant: "warning" });
        }
      }
      const sent = await comments.sendPrompt(buildDesignOutputRequest(kind, relative, brief, socialPreset(socialId)), []);
      if (sent.ok) {
        toast(isExperimentalOutput(kind) ? `Created the ${DESIGN_OUTPUT_LABELS[kind].toLowerCase()} starter and asked the agent to refine it.` : `Asked the agent to design the ${DESIGN_OUTPUT_LABELS[kind].toLowerCase()}`);
        setBrief("");
        setOpen(false);
      } else toast(sent.reason || "The request could not be sent.", { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Button size="xs" variant="outline" disabled={disabled} data-testid="design-outputs-open" onClick={() => setOpen((value) => !value)}>
        <SparklesIcon className="size-3.5" aria-hidden="true" /> New output
      </Button>
      {open ? (
        <div className="flex w-full flex-wrap items-center gap-2 text-ui-sm" data-testid="design-outputs-panel">
          <Select value={kind} onValueChange={(nextValue) => setKind(nextValue as DesignOutputKind)}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Output kind" data-testid="design-outputs-kind">
<SelectValue />
</SelectTrigger>
<SelectContent>
            {OUTPUT_KINDS.map((entry) => (
              <SelectItem value={entry} key={entry}>
                {DESIGN_OUTPUT_LABELS[entry]}
              </SelectItem>
            ))}
          </SelectContent>
</Select>
          {kind === "social" ? (
            <Select value={socialId} onValueChange={(nextValue) => setSocialId(nextValue)}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Social size" data-testid="design-outputs-social">
<SelectValue />
</SelectTrigger>
<SelectContent>
              {SOCIAL_PRESETS.map((preset) => (
                <SelectItem value={preset.id} key={preset.id}>
                  {preset.label}
                </SelectItem>
              ))}
            </SelectContent>
</Select>
          ) : null}
          <input className="min-w-40 flex-1 rounded border border-border bg-transparent px-1.5 py-0.5" aria-label="Brief for the agent" placeholder="Brief (optional)" value={brief} onChange={(event) => setBrief(event.target.value)} />
          <Button size="xs" disabled={busy} data-testid="design-outputs-start" onClick={() => void start()}>
            Create and send
          </Button>
        </div>
      ) : null}
    </>
  );
}
