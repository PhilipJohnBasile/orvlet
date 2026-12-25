import type { OrvletNewLink } from "@orvlet/shared";
import { useMemo } from "react";
import { Button } from "@/components/ui/button.js";
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { setPendingDraftLinkModel } from "@/lib/draftLinkModel.js";
import { requestOpenProjectNewTask } from "@/lib/projectNewTaskEvents.js";
import { Exact, Field, SourceField, UntrustedNotice } from "@/sharing/orvletLinkSheetParts.js";
import { useTabStore } from "@/store/TabStoreProvider.js";
import { isWorkspaceTab } from "@/store/tabStore.js";

/** The open local project a draft link names: an exact folder path, else a folder named like the repository. */
export function matchNewLinkProject(
  link: Pick<OrvletNewLink, "workspace" | "repo">,
  tabs: ReadonlyArray<{ workspacePath: string; label?: string; workspaceIdentity?: string; remoteSessionId?: string; workspacePurpose?: string }>,
): string | undefined {
  const local = tabs.filter((tab) => !tab.workspaceIdentity?.trim() && !tab.remoteSessionId && tab.workspacePurpose !== "conversation");
  if (link.workspace) return local.find((tab) => tab.workspacePath === link.workspace)?.workspacePath;
  const name = link.repo?.split("/").pop()?.toLowerCase();
  if (!name) return undefined;
  const matches = local.filter((tab) => (tab.workspacePath.split(/[\\/]/u).pop() ?? "").toLowerCase() === name);
  return matches.length === 1 ? matches[0]!.workspacePath : undefined;
}

/** Review of an `orvlet://new` link: Open draft puts the text in a new-task draft of the matching project; nothing is sent. */
export function NewLinkReview({ link, url, onClose }: { link: OrvletNewLink; url: string; onClose: () => void }) {
  const tabs = useTabStore((state) => state.tabs);
  const target = useMemo(() => matchNewLinkProject(link, tabs.filter(isWorkspaceTab)), [link, tabs]);
  const open = () => {
    if (!target) return;
    if (link.model) setPendingDraftLinkModel({ workspacePath: target, ...(link.provider ? { provider: link.provider } : {}), model: link.model });
    const reference = link.pr ? `Pull request #${link.pr}` : "";
    const prompt = [reference, link.prompt].filter(Boolean).join("\n\n");
    requestOpenProjectNewTask({ workspacePath: target, ...(prompt ? { prompt } : {}) });
    onClose();
  };
  return (
    <>
      <DialogHeader>
        <DialogTitle>Open a draft from a link?</DialogTitle>
        <DialogDescription>The text goes into a draft. Nothing is sent and no permission changes.</DialogDescription>
      </DialogHeader>
      <div className="max-h-[60vh] space-y-3 overflow-y-auto pr-1">
        <UntrustedNotice action="Open draft" />
        <Field label="Project" testId="orvlet-link-new-project">
          {target ?? "No open project matches this link."}
        </Field>
        {link.prompt ? (
          <Field label="Draft text">
            <Exact value={link.prompt} testId="orvlet-link-new-prompt" />
          </Field>
        ) : null}
        {link.provider || link.model ? (
          <Field label="Requested model (applied to the draft only if you can select it)">
            {[link.provider, link.model].filter(Boolean).join(" / ")}
          </Field>
        ) : null}
        {link.pr ? <Field label="Pull request">#{link.pr} (named at the top of the draft)</Field> : null}
        {link.notices.map((notice) => (
          <p key={notice} className="text-ui-sm text-foreground-subtle" data-testid="orvlet-link-new-notice">
            {notice}
          </p>
        ))}
        <SourceField url={url} />
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button type="button" disabled={!target} onClick={open} data-testid="orvlet-link-new-open">
          Open draft
        </Button>
      </DialogFooter>
    </>
  );
}
