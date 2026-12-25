import { createContext, useContext, useId, type ReactNode } from "react";
import { ImageOffIcon } from "lucide-react";
import { encodeMarkdownArtifactImageSource } from "@orvlet/shared";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { useAnswerInteractionState } from "./InteractiveAnswerState.js";
import {
  answerBoardImageSourceKind,
  answerBoardState,
  itemBoardTags,
  type BoardComponent,
} from "./interactiveAnswerBoardModel.js";

/**
 * Draws one board image through the conversation's approved Markdown image route (workspace
 * preview, assistant artifacts, remote hosts only after an explicit click, enlarge dialog). The
 * assistant message provides it; elsewhere a board shows the alternative text instead.
 */
export type AnswerImageRenderer = (image: { src: string; alt: string; className: string; triggerClassName: string }) => ReactNode;
export const AnswerImageRendererContext = createContext<AnswerImageRenderer | null>(null);

const LAYOUT_CLASS: Record<NonNullable<BoardComponent["layout"]>, string> = {
  gallery: "grid-cols-[repeat(auto-fill,minmax(min(100%,11rem),1fr))]",
  mosaic: "grid-cols-[repeat(auto-fill,minmax(min(100%,11rem),1fr))] sm:[&>*:first-child]:col-span-2",
  comparison: "grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))]",
};

function UnavailableImage({ alt, reason }: { alt: string; reason?: "outside" }) {
  return (
    <div className="flex h-40 w-full flex-col items-center justify-center gap-1 rounded-xl border border-border bg-card p-3 text-center text-ui-caption text-foreground-subtle" role="img" aria-label={reason ? `${alt}. Not shown: the file is outside the workspace.` : alt} data-board-image={reason ?? "unavailable"}>
      <ImageOffIcon aria-hidden className="size-5 shrink-0" />
      <span className="min-w-0 break-words">{alt}</span>
      {reason ? <span className="min-w-0 break-words text-ui-xs">Not shown: the file is outside the workspace.</span> : null}
    </div>
  );
}

export function AnswerBoard({ component, stateKey }: { component: BoardComponent; stateKey: string }) {
  const prefix = useId();
  const renderImage = useContext(AnswerImageRendererContext);
  const [state, update] = useAnswerInteractionState(stateKey);
  const { chosen, visible, filtered } = answerBoardState(component, state.board);
  const choose = (filter: string, value: string | null) =>
    update((current) => {
      const filters = { ...current.board?.filters };
      if (value === null) delete filters[filter];
      else filters[filter] = value;
      return { ...current, board: { filters } };
    });
  const layout = component.layout ?? "gallery";
  return (
    <div className="min-w-0 space-y-3">
      {component.filters?.map((filter) => (
        <div key={filter.id} className="flex min-w-0 flex-wrap items-center gap-2" role="group" aria-labelledby={`${prefix}-${filter.id}`}>
          <span id={`${prefix}-${filter.id}`} className="text-ui-caption text-foreground-subtle">{filter.label}</span>
          {[null, ...filter.options].map((option) => {
            const value = option?.label ?? null;
            const selected = (chosen[filter.id] ?? null) === value;
            return (
              <Button
                key={value ?? ""}
                type="button"
                size="xs"
                variant={selected ? "secondary" : "outline"}
                className="h-auto max-w-full whitespace-normal break-words"
                aria-pressed={selected}
                data-board-filter={filter.id}
                data-board-option={value ?? "All"}
                onClick={() => choose(filter.id, value)}
              >
                {option?.color ? (
                  <span aria-hidden className="inline-block size-3 shrink-0 rounded-sm border border-border" style={{ backgroundColor: option.color }} />
                ) : null}
                <span className="min-w-0 break-words">{value ?? "All"}</span>
              </Button>
            );
          })}
        </div>
      ))}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-ui-caption text-foreground-subtle" role="status" aria-live="polite" data-board-count={visible.length}>
          {filtered ? `Showing ${visible.length} of ${component.items.length}` : `${component.items.length} images`}
        </p>
        {filtered ? (
          <Button type="button" variant="ghost" size="xs" onClick={() => update((current) => ({ ...current, board: {} }))}>
            Reset filters
          </Button>
        ) : null}
      </div>
      {visible.length === 0 ? (
        <div className="rounded-lg bg-surface p-4 text-center text-ui-caption" data-board-empty="">
          No images match these filters.{" "}
          <Button type="button" variant="link" size="xs" className="h-auto p-0" onClick={() => update((current) => ({ ...current, board: {} }))}>
            Show all
          </Button>
        </div>
      ) : (
        <ul className={cn("grid min-w-0 gap-3", LAYOUT_CLASS[layout])} data-markdown-image-gallery="" data-board-layout={layout}>
          {visible.map((item) => {
            const kind = answerBoardImageSourceKind(item.image.src);
            const src = kind === "artifact" ? encodeMarkdownArtifactImageSource(item.image.src) : item.image.src;
            return (
              <li key={item.id} className="min-w-0" data-board-item={item.id}>
                <figure className="flex min-w-0 flex-col gap-1.5" aria-labelledby={`${prefix}-${item.id}-title`}>
                  {kind === "outside" ? (
                    <UnavailableImage alt={item.image.alt} reason="outside" />
                  ) : renderImage ? (
                    renderImage({
                      src,
                      alt: item.image.alt,
                      className: "h-40 w-full max-h-none rounded-xl object-cover",
                      triggerClassName: "my-0 w-full max-w-full",
                    })
                  ) : (
                    <UnavailableImage alt={item.image.alt} />
                  )}
                  <figcaption className="min-w-0 space-y-0.5">
                    <span id={`${prefix}-${item.id}-title`} className="block break-words text-ui-base font-medium">{item.title}</span>
                    <span className="block whitespace-pre-wrap break-words text-ui-caption">{item.caption}</span>
                    <span className="block break-words text-ui-xs text-foreground-subtle" data-board-credit="">{item.credit}</span>
                    {component.filters?.length ? (
                      <span className="block break-words text-ui-xs text-foreground-subtle">
                        {component.filters
                          .map((filter) => itemBoardTags(item, filter.id).join(", "))
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    ) : null}
                  </figcaption>
                </figure>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
