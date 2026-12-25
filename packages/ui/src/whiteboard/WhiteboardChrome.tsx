/* eslint-disable max-lines -- One floating chrome module keeps the toolbar, style panel, menu and help visually consistent; each export is independent. */
import type { ReactNode } from "react";
import {
  ArrowUpRightIcon,
  CircleIcon,
  DiamondIcon,
  DownloadIcon,
  EraserIcon,
  FileJsonIcon,
  FrameIcon,
  HandIcon,
  HelpCircleIcon,
  ImageIcon,
  MessageSquareIcon,
  MinusIcon,
  MoreHorizontalIcon,
  MousePointer2Icon,
  PencilIcon,
  PlusIcon,
  PresentationIcon,
  Redo2Icon,
  SquareIcon,
  StickyNoteIcon,
  Trash2Icon,
  TypeIcon,
  Undo2Icon,
  UploadIcon,
  XIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";

export type PaneTool =
  | "select"
  | "hand"
  | "pen"
  | "eraser"
  | "rect"
  | "diamond"
  | "ellipse"
  | "arrow"
  | "line"
  | "text"
  | "note"
  | "frame";

export type StrokeStyleValue = "solid" | "dashed" | "dotted";
export type SloppinessValue = 0 | 1 | 2;
export type ArrowTypeValue = "straight" | "elbow" | "curve";
export type ArrowheadValue = "none" | "arrow";

export interface WhiteboardStyleValues {
  color: string;
  strokeWidth: number;
  dash: StrokeStyleValue;
  sloppiness: SloppinessValue;
  arrowType: ArrowTypeValue;
  arrowhead: ArrowheadValue;
  opacity: number;
}

export const STROKE_COLORS = [
  { value: "#f8fafc", label: "White" },
  { value: "#ef4444", label: "Red" },
  { value: "#22c55e", label: "Green" },
  { value: "#3b82f6", label: "Blue" },
  { value: "#f97316", label: "Orange" },
  { value: "#94a3b8", label: "Gray" },
] as const;

const TOOL_DEFINITIONS: Array<{ tool: PaneTool; label: string; shortcut: string; icon: typeof PencilIcon }> = [
  { tool: "select", label: "Selection", shortcut: "V", icon: MousePointer2Icon },
  { tool: "hand", label: "Hand", shortcut: "H", icon: HandIcon },
  { tool: "pen", label: "Pen", shortcut: "P", icon: PencilIcon },
  { tool: "rect", label: "Rectangle", shortcut: "R", icon: SquareIcon },
  { tool: "diamond", label: "Diamond", shortcut: "D", icon: DiamondIcon },
  { tool: "ellipse", label: "Ellipse", shortcut: "O", icon: CircleIcon },
  { tool: "arrow", label: "Arrow", shortcut: "A", icon: ArrowUpRightIcon },
  { tool: "line", label: "Line", shortcut: "L", icon: MinusIcon },
  { tool: "text", label: "Text", shortcut: "T", icon: TypeIcon },
  { tool: "note", label: "Note", shortcut: "N", icon: StickyNoteIcon },
  { tool: "frame", label: "Frame", shortcut: "F", icon: FrameIcon },
  { tool: "eraser", label: "Eraser", shortcut: "E", icon: EraserIcon },
];

export const TOOL_SHORTCUTS: Record<PaneTool, string> = Object.fromEntries(
  TOOL_DEFINITIONS.map((entry) => [entry.tool, entry.shortcut]),
) as Record<PaneTool, string>;

const floating = "rounded-xl border border-popover-border glass-popover text-foreground shadow-md";

export function WhiteboardToolbar({
  tool,
  onTool,
  menuOpen,
  onMenu,
  styleOpen,
  onToggleStyle,
}: {
  tool: PaneTool;
  onTool: (tool: PaneTool) => void;
  menuOpen: boolean;
  onMenu: () => void;
  styleOpen?: boolean;
  onToggleStyle?: () => void;
}) {
  return (
    <div
      className={cn("pointer-events-auto absolute left-1/2 top-3 z-30 flex w-fit max-w-[calc(100%-1.5rem)] -translate-x-1/2 items-center gap-0.5 overflow-x-auto p-1 scrollbar-hide", floating)}
      role="toolbar"
      aria-label="Whiteboard tools"
      data-testid="whiteboard-toolbar"
    >
      {TOOL_DEFINITIONS.map(({ tool: value, label, shortcut, icon: Icon }, index) => (
        <span key={value} className="flex items-center">
          {index === 1 || index === 3 || index === 11 ? <span aria-hidden="true" className="mx-1 h-6 w-px bg-border" /> : null}
          <button
            type="button"
            aria-label={label}
            aria-pressed={tool === value}
            title={`${label} — ${shortcut}`}
            data-testid={`whiteboard-tool-${value}`}
            onClick={() => onTool(value)}
            className={cn(
              "flex size-7 shrink-0 items-center justify-center rounded-lg text-foreground-subtle transition-colors hover:bg-hover hover:text-foreground",
              tool === value && "bg-selected text-foreground hover:bg-selected hover:text-foreground",
            )}
          >
            <Icon className="size-4" aria-hidden="true" />
          </button>
        </span>
      ))}
      <span aria-hidden="true" className="mx-1 h-5 w-px bg-border" />
      {onToggleStyle ? (
        <button
          type="button"
          aria-label={styleOpen ? "Hide style panel" : "Show style panel"}
          aria-pressed={Boolean(styleOpen)}
          title={styleOpen ? "Hide style panel" : "Show style panel"}
          data-testid="whiteboard-style-toggle"
          onClick={onToggleStyle}
          className={cn(
            "flex h-7 shrink-0 items-center justify-center rounded-lg px-2 text-ui-sm font-medium text-foreground-subtle transition-colors hover:bg-hover hover:text-foreground",
            styleOpen && "bg-selected text-foreground",
          )}
        >
          Style
        </button>
      ) : null}
      <button
        type="button"
        aria-label="More"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        title="More"
        data-testid="whiteboard-more"
        onClick={onMenu}
        className={cn(
          "flex size-7 shrink-0 items-center justify-center rounded-lg text-foreground-subtle transition-colors hover:bg-hover hover:text-foreground",
          menuOpen && "bg-hover text-foreground",
        )}
      >
        <MoreHorizontalIcon className="size-4" aria-hidden="true" />
      </button>
    </div>
  );
}

export function WhiteboardHint() {
  return (
    <p className="pointer-events-none absolute left-1/2 top-[3.75rem] z-20 max-w-[calc(100%-1rem)] -translate-x-1/2 truncate rounded-md border border-border/60 bg-popover/85 px-2.5 py-0.5 text-ui-xs text-foreground-subtle backdrop-blur-sm @max-[480px]/whiteboard:hidden">
      Hold ⌘ and double-click or press ⌘ + Enter to edit points
    </p>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-1.5" aria-label={title}>
      <h3 className="text-ui-xs font-medium text-foreground-subtle">{title}</h3>
      {children}
    </section>
  );
}

function OptionButton({
  active,
  label,
  onClick,
  children,
  testId,
}: {
  active: boolean;
  label: string;
  onClick: () => void;
  children: ReactNode;
  testId?: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={active}
      title={label}
      onClick={onClick}
      data-testid={testId}
      className={cn(
        "flex h-7 min-w-7 flex-1 items-center justify-center rounded-md border border-transparent px-1 text-foreground-subtle transition-colors hover:bg-hover hover:text-foreground",
        active && "border-border bg-selected text-foreground",
      )}
    >
      {children}
    </button>
  );
}

const dashPreview = (style: StrokeStyleValue) => (
  <svg viewBox="0 0 28 8" className="h-2 w-7" aria-hidden="true">
    <line x1="1" y1="4" x2="27" y2="4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeDasharray={style === "dashed" ? "7 4" : style === "dotted" ? "1 4" : undefined} />
  </svg>
);

const sloppyPreview = (level: SloppinessValue) => (
  <svg viewBox="0 0 28 8" className="h-2 w-7" aria-hidden="true">
    <path d={level === 0 ? "M1 4 H27" : level === 1 ? "M1 4 C5 1, 7 7, 11 4 S19 1, 23 5 S26 4, 27 4" : "M1 5 C4 0, 6 8, 9 4 S14 0, 18 7 S24 1, 27 5"} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
  </svg>
);

const arrowTypePreview = (type: ArrowTypeValue) => (
  <svg viewBox="0 0 28 14" className="h-3.5 w-7" aria-hidden="true">
    {type === "elbow" ? <path d="M2 12 H14 V2 H26" fill="none" stroke="currentColor" strokeWidth="1.6" /> : type === "curve" ? <path d="M2 12 Q14 -2 26 4" fill="none" stroke="currentColor" strokeWidth="1.6" /> : <path d="M2 12 L26 2" fill="none" stroke="currentColor" strokeWidth="1.6" />}
    <path d="M21 2 L26 2 L25 7" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

export function WhiteboardStylePanel({
  values,
  onChange,
  sections,
  hasSelection,
  onLayer,
  onClose,
}: {
  values: WhiteboardStyleValues;
  onChange: (patch: Partial<WhiteboardStyleValues>) => void;
  sections: { stroke: boolean; width: boolean; dash: boolean; sloppiness: boolean; arrow: boolean; opacity: boolean; layers: boolean };
  hasSelection: boolean;
  onLayer: (direction: "backward" | "forward" | "back" | "front") => void;
  onClose?: () => void;
}) {
  const empty = !sections.stroke && !sections.width && !sections.dash && !sections.sloppiness && !sections.arrow && !sections.opacity && !sections.layers;
  return (
    <aside
      className={cn("pointer-events-auto absolute left-3 top-[4.25rem] z-20 max-h-[calc(100%-8.25rem)] w-48 max-w-[calc(100%-1.5rem)] overflow-y-auto p-3", floating)}
      aria-label="Style"
      data-testid="whiteboard-style-panel"
    >
      <div className="mb-2.5 flex min-w-0 items-center justify-between gap-2">
        <h2 className="shrink-0 text-ui-sm font-semibold text-foreground">Style</h2>
        <span className="min-w-0 truncate text-ui-xs text-foreground-subtle">{hasSelection ? "Selected" : "New objects"}</span>
        {onClose ? (
          <button
            type="button"
            aria-label="Hide style panel"
            onClick={onClose}
            className="flex size-5 shrink-0 items-center justify-center rounded-md text-foreground-subtle hover:bg-hover hover:text-foreground"
          >
            <XIcon className="size-3.5" aria-hidden="true" />
          </button>
        ) : null}
      </div>
      {empty ? (
        <p className="text-ui-xs leading-relaxed text-foreground-subtle">Select an object, or pick a drawing tool, to change its style.</p>
      ) : (
        <div className="space-y-3.5">
          {sections.stroke ? (
            <Section title="Stroke">
              <div className="flex flex-wrap gap-1.5" role="group" aria-label="Stroke color">
                {STROKE_COLORS.map((swatch) => (
                  <button
                    key={swatch.value}
                    type="button"
                    aria-label={swatch.label}
                    aria-pressed={values.color === swatch.value}
                    title={swatch.label}
                    data-testid={`whiteboard-color-${swatch.label.toLocaleLowerCase()}`}
                    onClick={() => onChange({ color: swatch.value })}
                    className={cn(
                      "size-6 rounded-full ring-1 ring-inset ring-foreground/20 transition-transform hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      values.color === swatch.value && "ring-2 ring-brand ring-offset-2 ring-offset-popover",
                    )}
                    style={{ backgroundColor: swatch.value }}
                  />
                ))}
              </div>
            </Section>
          ) : null}
          {sections.width ? (
            <Section title="Stroke width">
              <div className="flex gap-1" role="group" aria-label="Stroke width">
                {[2, 4, 8].map((width) => (
                  <OptionButton key={width} active={values.strokeWidth === width} label={`Stroke width ${width}`} testId={`whiteboard-width-${width}`} onClick={() => onChange({ strokeWidth: width })}>
                    <svg viewBox="0 0 28 12" className="h-3 w-7" aria-hidden="true">
                      <line x1="1" y1="6" x2="27" y2="6" stroke="currentColor" strokeWidth={width / 2} strokeLinecap="round" />
                    </svg>
                  </OptionButton>
                ))}
              </div>
            </Section>
          ) : null}
          {sections.dash ? (
            <Section title="Stroke style">
              <div className="flex gap-1" role="group" aria-label="Stroke style">
                {(["solid", "dashed", "dotted"] as const).map((style) => (
                  <OptionButton key={style} active={values.dash === style} label={`Stroke style ${style}`} testId={`whiteboard-dash-${style}`} onClick={() => onChange({ dash: style })}>
                    {dashPreview(style)}
                  </OptionButton>
                ))}
              </div>
            </Section>
          ) : null}
          {sections.sloppiness ? (
            <Section title="Sloppiness">
              <div className="flex gap-1" role="group" aria-label="Sloppiness">
                {([0, 1, 2] as const).map((level) => (
                  <OptionButton key={level} active={values.sloppiness === level} label={`Sloppiness ${level}`} testId={`whiteboard-sloppiness-${level}`} onClick={() => onChange({ sloppiness: level })}>
                    {sloppyPreview(level)}
                  </OptionButton>
                ))}
              </div>
            </Section>
          ) : null}
          {sections.arrow ? (
            <>
              <Section title="Arrow type">
                <div className="flex gap-1" role="group" aria-label="Arrow type">
                  {(["straight", "elbow", "curve"] as const).map((type) => (
                    <OptionButton key={type} active={values.arrowType === type} label={`Arrow type ${type}`} testId={`whiteboard-arrow-${type}`} onClick={() => onChange({ arrowType: type })}>
                      {arrowTypePreview(type)}
                    </OptionButton>
                  ))}
                </div>
              </Section>
              <Section title="Arrowheads">
                <div className="flex gap-1" role="group" aria-label="Arrowheads">
                  <OptionButton active={values.arrowhead === "none"} label="No arrowhead" testId="whiteboard-arrowhead-none" onClick={() => onChange({ arrowhead: "none" })}>
                    <MinusIcon className="size-3.5" aria-hidden="true" />
                  </OptionButton>
                  <OptionButton active={values.arrowhead === "arrow"} label="Arrowhead" testId="whiteboard-arrowhead-arrow" onClick={() => onChange({ arrowhead: "arrow" })}>
                    <ArrowUpRightIcon className="size-3.5" aria-hidden="true" />
                  </OptionButton>
                </div>
              </Section>
            </>
          ) : null}
          {sections.opacity ? (
            <Section title="Opacity">
              <div className="flex items-center gap-2">
                <input
                  type="range"
                  min="0"
                  max="100"
                  step="1"
                  value={Math.round(values.opacity * 100)}
                  aria-label="Opacity"
                  data-testid="whiteboard-opacity"
                  onChange={(event) => onChange({ opacity: Number(event.target.value) / 100 })}
                  className="h-1.5 min-w-0 flex-1 accent-[var(--color-primary)]"
                />
                <span className="w-8 text-right text-ui-xs tabular-nums text-foreground-subtle">{Math.round(values.opacity * 100)}</span>
              </div>
            </Section>
          ) : null}
          {sections.layers ? (
            <Section title="Layers">
              <div className="grid grid-cols-4 gap-1" role="group" aria-label="Layers">
                {([
                  ["back", "Send to back", "whiteboard-layer-back"],
                  ["backward", "Send backward", "whiteboard-layer-backward"],
                  ["forward", "Bring forward", "whiteboard-layer-forward"],
                  ["front", "Bring to front", "whiteboard-layer-front"],
                ] as const).map(([direction, label, testId]) => (
                  <button
                    key={direction}
                    type="button"
                    aria-label={label}
                    title={label}
                    data-testid={testId}
                    onClick={() => onLayer(direction)}
                    className="flex h-7 items-center justify-center rounded-md text-foreground-subtle hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {direction === "back" ? "⤓" : direction === "backward" ? "↓" : direction === "forward" ? "↑" : "⤒"}
                  </button>
                ))}
              </div>
            </Section>
          ) : null}
        </div>
      )}
    </aside>
  );
}

export function WhiteboardBottomBar({
  zoom,
  onZoom,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  onComment,
  onPresent,
  onHelp,
}: {
  zoom: number;
  onZoom: (delta: number) => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onComment: () => void;
  onPresent: () => void;
  onHelp: () => void;
}) {
  const iconButton = "flex size-7 shrink-0 items-center justify-center rounded-lg text-foreground-subtle transition-colors hover:bg-hover hover:text-foreground disabled:cursor-not-allowed disabled:text-foreground-subtlest disabled:opacity-100";
  return (
    <div className={cn("pointer-events-auto absolute bottom-3 left-3 z-30 flex max-w-[calc(100%-1.5rem)] items-center gap-0.5 overflow-x-auto p-1 scrollbar-hide", floating)} role="group" aria-label="View and edit">
      <button type="button" className={iconButton} aria-label="Zoom out" title="Zoom out" data-testid="whiteboard-zoom-out" onClick={() => onZoom(-0.25)}>
        <MinusIcon className="size-4" aria-hidden="true" />
      </button>
      <button type="button" className="min-w-10 shrink-0 rounded-md px-1 text-ui-xs tabular-nums text-foreground-subtle hover:bg-hover hover:text-foreground" aria-label="Reset zoom to 100%" title="Reset zoom" data-testid="whiteboard-zoom-label" onClick={() => onZoom(1 - zoom)}>
        {Math.round(zoom * 100)}%
      </button>
      <button type="button" className={iconButton} aria-label="Zoom in" title="Zoom in" data-testid="whiteboard-zoom-in" onClick={() => onZoom(0.25)}>
        <PlusIcon className="size-4" aria-hidden="true" />
      </button>
      <span aria-hidden="true" className="mx-0.5 h-5 w-px shrink-0 bg-border" />
      <button type="button" className={iconButton} aria-label="Undo" title="Undo — ⌘Z" data-testid="whiteboard-undo" disabled={!canUndo} onClick={onUndo}>
        <Undo2Icon className="size-4" aria-hidden="true" />
      </button>
      <button type="button" className={iconButton} aria-label="Redo" title="Redo — ⇧⌘Z" data-testid="whiteboard-redo" disabled={!canRedo} onClick={onRedo}>
        <Redo2Icon className="size-4" aria-hidden="true" />
      </button>
      <span aria-hidden="true" className="mx-0.5 h-5 w-px shrink-0 bg-border" />
      <button type="button" className={iconButton} aria-label="Add to chat" title="Add to chat" data-testid="whiteboard-comment" onClick={onComment}>
        <MessageSquareIcon className="size-4" aria-hidden="true" />
      </button>
      <button type="button" className={iconButton} aria-label="Present" title="Present full screen" data-testid="whiteboard-present" onClick={onPresent}>
        <PresentationIcon className="size-4" aria-hidden="true" />
      </button>
      <button type="button" className={iconButton} aria-label="Help" title="Help and shortcuts" data-testid="whiteboard-help" onClick={onHelp}>
        <HelpCircleIcon className="size-4" aria-hidden="true" />
      </button>
    </div>
  );
}

export function WhiteboardMenu({
  open,
  boardName,
  onRename,
  onExportPng,
  onExportSvg,
  onExportFile,
  onOpenFile,
  onClear,
  onClose,
}: {
  open: boolean;
  boardName: string;
  onRename: (name: string) => void;
  onExportPng: () => void;
  onExportSvg: () => void;
  onExportFile: () => void;
  onOpenFile: () => void;
  onClear: () => void;
  onClose: () => void;
}) {
  if (!open) return null;
  const item = "flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-ui-sm text-foreground hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
  return (
    <div
      className={cn("absolute right-3 top-14 z-40 w-60 p-2", floating)}
      role="menu"
      aria-label="Board menu"
      data-testid="whiteboard-menu"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
        }
      }}
    >
      <label className="mb-1 block px-2.5 pt-1 text-ui-xs font-medium text-foreground-subtle" htmlFor="whiteboard-name">Board name</label>
      <input
        id="whiteboard-name"
        value={boardName}
        onChange={(event) => onRename(event.target.value)}
        aria-label="Whiteboard name"
        className="mb-2 w-full rounded-lg border border-input-border bg-input px-2.5 py-1.5 text-ui-sm text-foreground outline-none focus:border-ring"
      />
      <div className="mb-1 h-px bg-border" />
      <button type="button" role="menuitem" className={item} data-testid="whiteboard-export-png" onClick={() => { onExportPng(); onClose(); }}>
        <ImageIcon className="size-4 text-foreground-subtle" aria-hidden="true" />Export PNG
      </button>
      <button type="button" role="menuitem" className={item} data-testid="whiteboard-export-svg" onClick={() => { onExportSvg(); onClose(); }}>
        <DownloadIcon className="size-4 text-foreground-subtle" aria-hidden="true" />Export SVG
      </button>
      <button type="button" role="menuitem" className={item} data-testid="whiteboard-export-file" onClick={() => { onExportFile(); onClose(); }}>
        <FileJsonIcon className="size-4 text-foreground-subtle" aria-hidden="true" />Save editable file…
      </button>
      <div className="my-1 h-px bg-border" />
      <button type="button" role="menuitem" className={item} data-testid="whiteboard-open-file" onClick={() => { onOpenFile(); onClose(); }}>
        <UploadIcon className="size-4 text-foreground-subtle" aria-hidden="true" />Open board file…
      </button>
      <button type="button" role="menuitem" className={cn(item, "text-destructive hover:bg-destructive/10")} data-testid="whiteboard-clear" onClick={() => { onClear(); onClose(); }}>
        <Trash2Icon className="size-4" aria-hidden="true" />Clear board
      </button>
    </div>
  );
}

export function WhiteboardHelpDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  if (!open) return null;
  return (
    <div className="absolute inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-labelledby="whiteboard-help-title" className={cn("max-h-full w-full max-w-md overflow-y-auto p-4", floating)} data-testid="whiteboard-help-dialog">
        <div className="mb-3 flex items-center justify-between">
          <h2 id="whiteboard-help-title" className="text-ui-base font-semibold text-foreground">Whiteboard help</h2>
          <Button type="button" variant="ghost" size="icon-md" aria-label="Close help" onClick={onClose}>
            <XIcon className="size-4" aria-hidden="true" />
          </Button>
        </div>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-ui-xs text-foreground">
          {[["V / H", "Selection / hand"], ["P / E", "Pen / eraser"], ["R / D / O", "Rectangle / diamond / ellipse"], ["A / L", "Arrow / line"], ["T / N / F", "Text / note / frame"], ["⌘Z / ⇧⌘Z", "Undo / redo"], ["⌘+Enter", "Edit the points of a selected line"], ["+ / −", "Zoom in / out"], ["Delete", "Remove the selected shape"], ["Arrows", "Move the selected shape (⇧ for 10 px)"], ["⌘ + wheel", "Zoom at the pointer"], ["Esc", "Close menus and clear the selection"]].map(([keys, action]) => (
            <div key={keys} className="contents">
              <dt className="whitespace-nowrap rounded-sm bg-surface px-1.5 py-0.5 font-mono text-ui-xs text-foreground">{keys}</dt>
              <dd className="text-foreground-subtle">{action}</dd>
            </div>
          ))}
        </dl>
        <p className="mt-3 text-ui-xs leading-relaxed text-foreground-subtle">The board is saved in this project under .orvlet/whiteboards, so the assistant can add shapes without changing your strokes.</p>
      </div>
    </div>
  );
}
