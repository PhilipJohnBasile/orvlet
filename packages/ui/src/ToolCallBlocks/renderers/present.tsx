// Deliverables card for the `present` tool (specs/present-deliverables.md): the summary as plain
// text and one row per deliverable that opens as an artifact, in the file preview or the browser.
import {
  FileDiffIcon,
  FileIcon,
  FileTextIcon,
  LinkIcon,
  PackageCheckIcon,
  SparklesIcon,
} from "lucide-react";
import { useMemo, type ReactNode } from "react";
import { useArtifactOpener } from "@/artifacts/ArtifactOpenerContext.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { ToolLayout } from "../ToolLayout.js";
import type { ToolCallBlockRenderContext } from "../shared.js";
import {
  deliverableOpenTarget,
  linkHost,
  parsePresentView,
  type DeliverableOpenTarget,
  type PresentDeliverableKind,
  type PresentDeliverableView,
} from "./presentDeliverables.js";

const PRESENT_ICON = <PackageCheckIcon className="size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />;

const KIND_ICONS: Record<PresentDeliverableKind, ReactNode> = {
  file: <FileIcon aria-hidden="true" className="size-3.5 shrink-0 text-foreground-subtlest" />,
  artifact: <SparklesIcon aria-hidden="true" className="size-3.5 shrink-0 text-foreground-subtlest" />,
  link: <LinkIcon aria-hidden="true" className="size-3.5 shrink-0 text-foreground-subtlest" />,
  diff: <FileDiffIcon aria-hidden="true" className="size-3.5 shrink-0 text-foreground-subtlest" />,
  report: <FileTextIcon aria-hidden="true" className="size-3.5 shrink-0 text-foreground-subtlest" />,
};

const ACTION_LABELS = { created: "Created", modified: "Modified", deleted: "Deleted" } as const;

function DeliverableRow(props: {
  item: PresentDeliverableView;
  target: DeliverableOpenTarget;
  onOpen: ((target: NonNullable<DeliverableOpenTarget>) => void | Promise<void>) | null;
}) {
  const { item, target, onOpen } = props;
  const secondary = item.path ?? (item.url ? linkHost(item.url) : undefined);
  const body = (
    <>
      <span className="flex min-w-0 items-center gap-1.5">
        {KIND_ICONS[item.kind]}
        <span className="min-w-0 truncate font-medium text-foreground">{item.title}</span>
        {target && target.type !== "link" && target.outsideWorkspace ? (
          <span className="shrink-0 rounded-md bg-tag px-1 text-ui-xs text-warning" data-testid="deliverable-outside">
            Outside the project
          </span>
        ) : null}
        {item.action ? (
          <span
            className="shrink-0 rounded-md bg-tag px-1 text-ui-xs text-foreground-subtle"
            data-testid="deliverable-action"
          >
            {ACTION_LABELS[item.action]}
          </span>
        ) : null}
      </span>
      {secondary ? (
        <span className="block min-w-0 truncate pl-5 text-ui-xs text-foreground-subtlest" title={item.path ?? item.url}>
          {secondary}
        </span>
      ) : null}
      {item.description ? (
        <span className="block whitespace-pre-wrap break-words pl-5 text-ui-sm text-foreground-subtle">
          {item.description}
        </span>
      ) : null}
    </>
  );
  if (target && onOpen) {
    const label =
      target.type === "artifact"
        ? `Open ${item.title} as artifact`
        : target.type === "file"
          ? `Open ${item.title}`
          : `Open link ${item.title}`;
    return (
      <li>
        <button
          type="button"
          aria-label={label}
          data-testid="deliverable-open"
          data-open-type={target.type}
          className="flex w-full min-w-0 flex-col rounded-md px-1 py-0.5 text-left text-ui-sm hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => void onOpen(target)}
        >
          {body}
        </button>
      </li>
    );
  }
  return (
    <li className="flex min-w-0 flex-col px-1 py-0.5 text-ui-sm" data-testid="deliverable-static">
      {body}
    </li>
  );
}

export function PresentToolCallBlock(context: ToolCallBlockRenderContext) {
  const { toolCall } = context.toolCallNode;
  const { workspacePath, onOpenCodeViewer, onOpenBrowserUrl } = context;
  const opener = useArtifactOpener();
  const view = useMemo(() => parsePresentView(toolCall.input, toolCall.output), [toolCall.input, toolCall.output]);
  const deliverables = view?.deliverables ?? [];
  const finished = toolCall.status === "completed";

  const confirm = useConfirmDialog();
  const open = async (target: NonNullable<DeliverableOpenTarget>) => {
    if (target.type !== "link" && target.outsideWorkspace) {
      const approved = await confirm({
        title: "Open a file outside this project?",
        description: `The deliverable points to ${target.path}, which is not inside this project.`,
        confirmLabel: "Open",
      });
      if (!approved) return;
    }
    if (target.type === "artifact" && opener?.available) {
      opener.open({ kind: "file", path: target.path, title: target.title });
      return;
    }
    if (target.type === "artifact" || target.type === "file") {
      onOpenCodeViewer?.({ type: "file", title: target.title, path: target.path });
      return;
    }
    onOpenBrowserUrl?.(target.url);
  };
  const canOpen = (target: DeliverableOpenTarget): boolean => {
    if (!target || !finished) return false;
    if (target.type === "link") return Boolean(onOpenBrowserUrl);
    if (target.type === "artifact" && opener?.available) return true;
    return Boolean(onOpenCodeViewer);
  };

  const content =
    view && (view.summary || deliverables.length > 0) ? (
      <div className="flex flex-col gap-2 pl-6" data-testid="present-deliverables">
        {view.summary ? (
          <p className="whitespace-pre-wrap break-words text-ui-sm text-foreground" data-testid="present-summary">
            {view.summary}
          </p>
        ) : null}
        {deliverables.length > 0 ? (
          <ul className="flex flex-col gap-1" aria-label="Deliverables">
            {deliverables.map((item, index) => {
              const target = deliverableOpenTarget(item, workspacePath);
              return (
                <DeliverableRow
                  key={`${index}:${item.path ?? item.url ?? item.title}`}
                  item={item}
                  target={target}
                  onOpen={canOpen(target) ? open : null}
                />
              );
            })}
          </ul>
        ) : null}
      </div>
    ) : null;

  const count = deliverables.length;
  return (
    <ToolLayout
      toolId={toolCall.toolId}
      icon={PRESENT_ICON}
      showIcon={context.showIcon !== false}
      canToggle={content !== null && (context.canToggle ?? true)}
      forceOpen={context.forceOpen ?? false}
      autoOpen={content !== null}
      kindLabel={context.kindLabelOverride ?? "Deliverables"}
      sourceLabel={context.sourceLabel}
      primaryText={
        <span className="truncate text-foreground-subtle">
          {count} {count === 1 ? "item" : "items"}
        </span>
      }
      statusLabel={context.statusLabel}
      statusTooltip={toolCall.status === "failed" ? context.errorText : undefined}
      showFailureStatus={toolCall.status === "failed"}
      isRunning={context.isRunning}
      title={toolCall.title}
      content={content}
    />
  );
}
