// Tool-card primitives of an A2UI surface (specs/a2ui-surfaces.md, "Tool-card primitives"): accordion,
// carousel, tag, callout, project/data image and an editable table. Existing components and tokens only;
// every control is a native or Radix control, so each is keyboard operable. Inputs write only to the
// surface's local data model.
import { useEffect, useState, type KeyboardEvent, type ReactNode } from "react";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import {
  a2uiTableCellPointer,
  resolveA2uiString,
  type A2uiEvalContext,
  type A2uiJson,
  type A2uiTable,
  type A2uiToolImage,
} from "@orvlet/shared/a2ui";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion.js";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { isAbsoluteFilePath, joinFilePath } from "@/lib/path.js";
import { cn } from "@/components/lib/utils.js";
import { logger } from "@/logger.js";
import { Placeholder, prop, type SurfaceRuntime } from "./A2uiParts.js";

type Slot = { child?: unknown; title?: unknown };
const slots = (value: unknown): Slot[] => (Array.isArray(value) ? (value as Slot[]) : []);

export function A2uiAccordion({ id, props, context, runtime, child }: { id: string; props: Record<string, unknown>; context: A2uiEvalContext; runtime: SurfaceRuntime; child: (childId: unknown, key: string) => ReactNode }) {
  const items = slots(prop(props, "items"));
  const open = (runtime.ui[`acc:${id}`] ?? "").split(",").filter(Boolean);
  const set = (next: string[]) => runtime.setUi(`acc:${id}`, next.join(","));
  const content = items.map((item, index) => (
    <AccordionItem key={index} value={String(index)}>
      <AccordionTrigger>{resolveA2uiString(item.title, context) || `Section ${index + 1}`}</AccordionTrigger>
      <AccordionContent>{child(item.child, `acc-${index}`)}</AccordionContent>
    </AccordionItem>
  ));
  return prop(props, "multiple") === true ? (
    <Accordion type="multiple" value={open} onValueChange={set}>
      {content}
    </Accordion>
  ) : (
    <Accordion type="single" collapsible value={open[0] ?? ""} onValueChange={(value) => set(value ? [value] : [])}>
      {content}
    </Accordion>
  );
}

export function A2uiCarousel({ id, props, label, runtime, child }: { id: string; props: Record<string, unknown>; label: string; runtime: SurfaceRuntime; child: (childId: unknown, key: string) => ReactNode }) {
  const items = slots(prop(props, "slides"));
  const index = Math.min(items.length - 1, Math.max(0, Number(runtime.ui[`car:${id}`] ?? "0") || 0));
  const go = (next: number) => runtime.setUi(`car:${id}`, String(Math.min(items.length - 1, Math.max(0, next))));
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === "ArrowRight") go(index + 1);
    else if (event.key === "ArrowLeft") go(index - 1);
    else return;
    event.preventDefault();
  };
  return (
    <div role="group" aria-roledescription="carousel" aria-label={label || "Carousel"} tabIndex={0} onKeyDown={onKeyDown} className="flex min-w-0 flex-col gap-2 rounded-md focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring">
      <div role="group" aria-roledescription="slide" aria-label={`${index + 1} of ${items.length}`} className="min-w-0 rounded-md border border-border p-2">
        {child(items[index]?.child, `slide-${index}`)}
      </div>
      <div className="flex items-center justify-between gap-2">
        <Button type="button" size="xs" variant="outline" disabled={index === 0} onClick={() => go(index - 1)}>
          <ChevronLeftIcon className="size-3.5" />
          Previous
        </Button>
        <span role="status" aria-live="polite" className="text-ui-sm text-foreground-subtle">
          Slide {index + 1} of {items.length}
        </span>
        <Button type="button" size="xs" variant="outline" disabled={index >= items.length - 1} onClick={() => go(index + 1)}>
          Next
          <ChevronRightIcon className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}

const TAG_STYLES: Record<string, string> = {
  neutral: "",
  info: "",
  success: "border-success/40 bg-success/10 text-success",
  warning: "border-warning/40 bg-warning/10 text-warning",
  danger: "",
};

export function A2uiTag({ props, context }: { props: Record<string, unknown>; context: A2uiEvalContext }) {
  const tone = typeof prop(props, "tone") === "string" ? (prop(props, "tone") as string) : "neutral";
  const variant = tone === "danger" ? "destructive" : tone === "info" ? "outline" : tone === "neutral" ? "secondary" : "outline";
  return (
    <Badge variant={variant} className={TAG_STYLES[tone]} data-a2ui-tone={tone}>
      {resolveA2uiString(prop(props, "text"), context).slice(0, 60)}
    </Badge>
  );
}

const CALLOUT_STYLES: Record<string, string> = {
  info: "border-card-border bg-card text-foreground",
  success: "border-success/40 bg-success/10 text-foreground",
  warning: "border-warning/40 bg-warning/10 text-foreground",
  danger: "border-destructive/40 bg-destructive/10 text-foreground",
};

export function A2uiCallout({ props, context }: { props: Record<string, unknown>; context: A2uiEvalContext }) {
  const tone = typeof prop(props, "tone") === "string" ? (prop(props, "tone") as string) : "info";
  const title = resolveA2uiString(prop(props, "title"), context);
  return (
    <div role="note" data-a2ui-tone={tone} className={cn("flex min-w-0 flex-col gap-0.5 rounded-lg border px-2 py-1.5 text-ui-base", CALLOUT_STYLES[tone])}>
      {title ? <p className="font-medium">{title}</p> : null}
      <p className="whitespace-pre-wrap break-words">{resolveA2uiString(prop(props, "text"), context)}</p>
    </div>
  );
}

function ProjectImage({ path, description, runtime }: { path: string; description: string; runtime: SurfaceRuntime }) {
  const services = useOptionalServices();
  const root = runtime.scope?.workspacePath;
  const [state, setState] = useState<{ url: string } | { error: string } | null>(null);
  useEffect(() => {
    setState(null);
    if (!services || !root) return;
    let disposed = false;
    const full = isAbsoluteFilePath(path) ? path : joinFilePath(root, path);
    services.fileService
      .readMediaPreview({ path: full, withinRoot: root })
      .then((preview) => {
        if (disposed) return;
        setState(/^image\/(?:png|jpeg|gif|webp)$/u.test(preview.mediaType) ? { url: `data:${preview.mediaType};base64,${preview.dataBase64}` } : { error: "This file is not a supported image." });
      })
      .catch((error: unknown) => {
        logger.warn("[a2ui] project image was not read", { error: error instanceof Error ? error.message : String(error) });
        if (!disposed) setState({ error: "This file is not in the project, is too large or cannot be read." });
      });
    return () => {
      disposed = true;
    };
  }, [services, root, path]);
  if (!services || !root) return <Placeholder>Project images need the project folder of this conversation.</Placeholder>;
  if (!state) return <Placeholder>Loading image…</Placeholder>;
  if ("error" in state) return <Placeholder>{state.error}</Placeholder>;
  return <img src={state.url} alt={description} className="max-h-64 max-w-full rounded-md object-contain" />;
}

export function A2uiToolImage({ image, description, runtime }: { image: A2uiToolImage; description: string; runtime: SurfaceRuntime }) {
  return image.kind === "data" ? (
    <img src={image.url} alt={description} className="max-h-64 max-w-full rounded-md object-contain" />
  ) : (
    <ProjectImage path={image.path} description={description} runtime={runtime} />
  );
}

function Cell({ value, label, editable, pointer, runtime }: { value: A2uiJson | undefined; label: string; editable: boolean; pointer: string | null; runtime: SurfaceRuntime }) {
  const structured = typeof value === "object" && value !== null;
  if (!editable || !pointer || structured)
    return <span className="whitespace-pre-wrap break-words">{structured ? "(structured value)" : value === undefined || value === null ? "" : String(value).slice(0, 2_000)}</span>;
  if (typeof value === "boolean") return <Checkbox aria-label={label} checked={value} onCheckedChange={(next) => runtime.setValue(pointer, next === true)} />;
  if (typeof value === "number")
    return (
      <Input
        aria-label={label}
        type="number"
        value={value}
        onChange={(event) => {
          const next = event.target.valueAsNumber;
          if (Number.isFinite(next)) runtime.setValue(pointer, next);
        }}
      />
    );
  return <Input aria-label={label} value={typeof value === "string" ? value : ""} onChange={(event) => runtime.setValue(pointer, event.target.value.slice(0, 2_000))} />;
}

export function A2uiDataTable({ table, label, runtime }: { table: A2uiTable; label: string; runtime: SurfaceRuntime }) {
  return (
    <div className="min-w-0 overflow-x-auto rounded-md border border-border">
      <table className="w-full text-left text-ui-base" aria-label={label || undefined}>
        <thead className="bg-muted/50 text-ui-sm">
          <tr>
            {table.columns.map((column) => (
              <th key={column.key} scope="col" className="px-2 py-1 font-medium">
                {column.title}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {table.rows.length === 0 ? (
            <tr>
              <td colSpan={table.columns.length} className="px-2 py-1 text-foreground-subtle">
                No rows
              </td>
            </tr>
          ) : null}
          {table.rows.map((row, rowIndex) => (
            <tr key={rowIndex} className="border-t border-border">
              {table.columns.map((column) => (
                <td key={column.key} className="px-2 py-1 align-top">
                  <Cell
                    value={Object.hasOwn(row, column.key) ? row[column.key] : undefined}
                    label={`${column.title}, row ${rowIndex + 1}`}
                    editable={column.editable}
                    pointer={a2uiTableCellPointer(table.segments, rowIndex, column.key)}
                    runtime={runtime}
                  />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
