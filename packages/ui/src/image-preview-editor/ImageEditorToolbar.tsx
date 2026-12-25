import {
  ArrowUpRightIcon,
  CircleIcon,
  EyeOffIcon,
  MousePointer2Icon,
  PencilIcon,
  Redo2Icon,
  SquareIcon,
  Trash2Icon,
  TypeIcon,
  Undo2Icon,
} from "lucide-react";
import { Button } from "@/components/ui/button.js";
import type { AnnotationTool } from "./geometry.js";

const ANNOTATION_TOOLS: ReadonlyArray<{
  id: AnnotationTool;
  label: string;
  Icon: typeof MousePointer2Icon;
}> = [
  { id: "select", label: "Select", Icon: MousePointer2Icon },
  { id: "pen", label: "Pen", Icon: PencilIcon },
  { id: "text", label: "Text", Icon: TypeIcon },
  { id: "rectangle", label: "Rectangle", Icon: SquareIcon },
  { id: "ellipse", label: "Ellipse", Icon: CircleIcon },
  { id: "arrow", label: "Arrow", Icon: ArrowUpRightIcon },
  { id: "redact", label: "Redact secrets", Icon: EyeOffIcon },
];

export interface ImageEditorToolbarProps {
  tool: AnnotationTool;
  onTool: (value: AnnotationTool) => void;
  color: string;
  onColor: (value: string) => void;
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  canDeleteSelected?: boolean;
  onDeleteSelected?: () => void;
  disabled: boolean;
}

export function ImageEditorToolbar({
  tool,
  onTool,
  color,
  onColor,
  undo,
  redo,
  canUndo,
  canRedo,
  canDeleteSelected = false,
  onDeleteSelected,
  disabled,
}: ImageEditorToolbarProps) {
  return (
    <div
      role="toolbar"
      aria-label="Image annotation tools"
      data-testid="image-editor-toolbar"
      className="flex min-h-0 flex-col items-center gap-1 overflow-y-auto overscroll-contain border-t border-border pt-1"
    >
      <div className="flex flex-col gap-0.5">
        {ANNOTATION_TOOLS.map(({ id, label, Icon }) => (
          <Button
            key={id}
            type="button"
            data-image-preview-tool={id}
            title={label}
            aria-label={label}
            aria-pressed={tool === id}
            disabled={disabled}
            onClick={() => onTool(id)}
            variant={tool === id ? "selected" : "ghost"}
            size="icon-lg"
          >
            <Icon />
          </Button>
        ))}
      </div>
      <div className="flex w-full justify-center border-y border-border py-2">
        <label className="relative flex size-8 cursor-pointer items-center justify-center rounded-lg focus-within:ring-2 focus-within:ring-brand">
          <span
            className="size-5 rounded-full border-2 border-popover ring-1 ring-border"
            style={{ backgroundColor: color }}
          />
          <input
            type="color"
            aria-label="Annotation color"
            title="Annotation color"
            value={color}
            onChange={(event) => onColor(event.target.value)}
            disabled={disabled}
            className="absolute inset-0 size-full cursor-pointer opacity-0"
          />
        </label>
      </div>
      <div className="flex flex-col gap-0.5">
        <Button
          type="button"
          data-image-preview-undo=""
          title="Undo"
          aria-label="Undo"
          disabled={disabled || !canUndo}
          onClick={undo}
          variant="ghost"
          size="icon-lg"
        >
          <Undo2Icon />
        </Button>
        <Button
          type="button"
          data-image-preview-redo=""
          title="Redo"
          aria-label="Redo"
          disabled={disabled || !canRedo}
          onClick={redo}
          variant="ghost"
          size="icon-lg"
        >
          <Redo2Icon />
        </Button>
        {onDeleteSelected ? (
          <Button
            type="button"
            data-image-preview-delete=""
            title="Delete selected annotation"
            aria-label="Delete selected annotation"
            disabled={disabled || !canDeleteSelected}
            onClick={onDeleteSelected}
            variant="ghost"
            size="icon-lg"
          >
            <Trash2Icon />
          </Button>
        ) : null}
      </div>
    </div>
  );
}
