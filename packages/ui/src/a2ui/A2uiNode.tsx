// One component of an A2UI surface (specs/a2ui-surfaces.md): the basic-catalog mapping to Orvlet
// controls. Text is React text; remote images, URLs, scripts and styles from the agent are never loaded.
import { useId, type CSSProperties, type ReactNode } from "react";
import {
  A2UI_MAX_CHILD_DEPTH,
  a2uiBindingPointer,
  a2uiText,
  checkA2uiPrimitive,
  isA2uiMcpCatalog,
  planA2uiMcpAction,
  isA2uiPrimitiveComponent,
  failingA2uiChecks,
  isA2uiRecord,
  isRenderedA2uiComponent,
  resolveA2uiBoolean,
  resolveA2uiChildren,
  resolveA2uiDynamic,
  resolveA2uiNumber,
  resolveA2uiString,
  safeA2uiRegex,
  type A2uiEvalContext,
  type A2uiJson,
} from "@orvlet/shared/a2ui";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input, inputVariants } from "@/components/ui/input.js";
import { Separator } from "@/components/ui/separator.js";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs.js";
import {
  A2uiButton,
  ALIGN,
  ChecksList,
  ICONS,
  JUSTIFY,
  Placeholder,
  prop,
  TEXT_VARIANTS,
  type SurfaceRuntime,
} from "./A2uiParts.js";
import { A2uiImage, A2uiMedia } from "./A2uiMedia.js";
import { A2uiMcpButton } from "./A2uiMcpButton.js";
import { A2uiVegaChart } from "./A2uiVegaChart.js";
import { A2uiAccordion, A2uiCallout, A2uiCarousel, A2uiDataTable, A2uiTag, A2uiToolImage } from "./A2uiPrimitives.js";

export function A2uiNode({ id, base, depth, ancestors, runtime }: { id: string; base: readonly string[]; depth: number; ancestors: readonly string[]; runtime: SurfaceRuntime }) {
  const controlId = useId();
  const component = runtime.surface.components.get(id);
  if (!component) return <Placeholder>Missing component {id}</Placeholder>;
  if (depth > A2UI_MAX_CHILD_DEPTH) return <Placeholder>This surface is nested too deeply to show.</Placeholder>;
  const cycleKey = `${id}@${base.join("/")}`;
  if (ancestors.includes(cycleKey)) return <Placeholder>Component {id} contains itself and is not shown.</Placeholder>;
  if (!component.catalogSupported)
    return component.catalogId ? (
      <Placeholder>
        Component {id} uses catalog {component.catalogId.slice(0, 200)}, which Orvlet does not render.
      </Placeholder>
    ) : (
      <Placeholder>Component {id} has no catalog: set a catalogId on the component or the surface.</Placeholder>
    );
  const name = component.component;
  if (!isRenderedA2uiComponent(name)) return <Placeholder>{name.slice(0, 64)} is not shown in Orvlet.</Placeholder>;
  const props = component.props;
  const context: A2uiEvalContext = {
    model: runtime.model,
    base,
    ...(isA2uiMcpCatalog(runtime.surface.catalogId) || isA2uiMcpCatalog(component.catalogId) ? { mcp: { results: [] } } : {}),
  };
  const primitive = isA2uiPrimitiveComponent(name) ? checkA2uiPrimitive(name, id, props, context) : null;
  if (primitive && !primitive.ok)
    return (
      <Placeholder>
        <span data-a2ui-refusal={primitive.path}>
          {name} refused: {primitive.path}: {primitive.reason}
        </span>
      </Placeholder>
    );
  const nextAncestors = [...ancestors, cycleKey];
  const child = (childId: unknown, childBase: readonly string[] = base, key?: string) =>
    typeof childId === "string" ? <A2uiNode key={key ?? childId} id={childId} base={childBase} depth={depth + 1} ancestors={nextAncestors} runtime={runtime} /> : null;
  const children = () => {
    const resolved = resolveA2uiChildren(prop(props, "children"), context);
    return (
      <>
        {resolved.children.map((entry) => child(entry.id, entry.base, entry.key))}
        {resolved.note ? <span className="text-ui-xs text-foreground-subtle">{resolved.note}</span> : null}
      </>
    );
  };
  const label = resolveA2uiString(prop(props, "label"), context);
  const accessibility = prop(props, "accessibility");
  const accessibleName = isA2uiRecord(accessibility) ? resolveA2uiString(accessibility.label, context) || undefined : undefined;
  const weight = typeof prop(props, "weight") === "number" ? (prop(props, "weight") as number) : undefined;
  const style: CSSProperties | undefined = weight !== undefined && weight > 0 && weight <= 100 ? { flexGrow: weight, flexBasis: 0 } : undefined;
  const pointer = a2uiBindingPointer(prop(props, "value"), base);
  const failing = failingA2uiChecks(prop(props, "checks"), context);
  const wrap = (node: ReactNode) => (
    <div className="min-w-0" style={style} data-a2ui-component={name} data-a2ui-id={id}>
      {node}
    </div>
  );
  switch (name) {
    case "Text": {
      const variant = a2uiText(prop(props, "variant") as A2uiJson);
      return wrap(
        <p className={cn("whitespace-pre-wrap break-words", TEXT_VARIANTS[variant] ?? TEXT_VARIANTS.body)} aria-label={accessibleName}>
          {resolveA2uiString(prop(props, "text"), context)}
        </p>,
      );
    }
    case "Image":
      return wrap(<A2uiImage url={resolveA2uiString(prop(props, "url"), context)} description={resolveA2uiString(prop(props, "description"), context)} runtime={runtime} />);
    case "Video":
    case "AudioPlayer":
      return wrap(
        <A2uiMedia
          kind={name === "Video" ? "video" : "audio"}
          name={name}
          url={resolveA2uiString(prop(props, "url"), context)}
          label={resolveA2uiString(prop(props, "description"), context) || accessibleName || ""}
          runtime={runtime}
        />,
      );
    case "VegaChart":
      return wrap(<A2uiVegaChart catalogId={component.catalogId} spec={prop(props, "spec")} context={context} />);
    case "Accordion":
      return wrap(<A2uiAccordion id={id} props={props} context={context} runtime={runtime} child={(childId, key) => child(childId, base, key)} />);
    case "Carousel":
      return wrap(<A2uiCarousel id={id} props={props} label={accessibleName ?? label} runtime={runtime} child={(childId, key) => child(childId, base, key)} />);
    case "Tag":
    case "Badge":
      return wrap(<A2uiTag props={props} context={context} />);
    case "Callout":
      return wrap(<A2uiCallout props={props} context={context} />);
    case "ToolImage":
      return primitive?.ok && primitive.image
        ? wrap(<A2uiToolImage image={primitive.image} description={resolveA2uiString(prop(props, "description"), context)} runtime={runtime} />)
        : null;
    case "DataTable":
      return primitive?.ok && primitive.table ? wrap(<A2uiDataTable table={primitive.table} label={accessibleName ?? label} runtime={runtime} />) : null;
    case "Icon": {
      const iconName = prop(props, "name");
      const Icon = typeof iconName === "string" && Object.hasOwn(ICONS, iconName) ? ICONS[iconName]! : null;
      return wrap(Icon ? <Icon className="size-4 text-foreground-subtle" aria-label={accessibleName} aria-hidden={accessibleName ? undefined : true} /> : <span className="inline-block size-2 rounded-full bg-foreground-subtlest" aria-hidden />);
    }
    case "Row":
    case "Column":
    case "List": {
      const direction = name === "Row" || prop(props, "direction") === "horizontal" ? "flex-row flex-wrap" : "flex-col";
      return (
        <div
          className={cn("flex min-w-0 gap-2", direction, JUSTIFY[a2uiText(prop(props, "justify") as A2uiJson)], ALIGN[a2uiText(prop(props, "align") as A2uiJson)] ?? "items-stretch")}
          style={style}
          role={name === "List" ? "list" : undefined}
          aria-label={accessibleName}
          data-a2ui-component={name}
          data-a2ui-id={id}
        >
          {children()}
        </div>
      );
    }
    case "Card":
      return wrap(<div className="min-w-0 rounded-lg border border-card-border bg-card p-3">{child(prop(props, "child"))}</div>);
    case "Divider":
      return wrap(<Separator orientation={prop(props, "axis") === "vertical" ? "vertical" : "horizontal"} />);
    case "Tabs": {
      const tabs = Array.isArray(prop(props, "tabs")) ? (prop(props, "tabs") as unknown[]).filter(isA2uiRecord).slice(0, 16) : [];
      if (!tabs.length) return <Placeholder>Tabs without tabs</Placeholder>;
      const selected = runtime.ui[`tab:${id}`] ?? "0";
      return wrap(
        <Tabs value={selected} onValueChange={(value) => runtime.setUi(`tab:${id}`, value)}>
          <TabsList>
            {tabs.map((tab, index) => (
              <TabsTrigger key={index} value={String(index)}>
                {resolveA2uiString(tab.title, context) || `Tab ${index + 1}`}
              </TabsTrigger>
            ))}
          </TabsList>
          {tabs.map((tab, index) => (
            <TabsContent key={index} value={String(index)} className="pt-2">
              {child(tab.child, base, `tab-${index}`)}
            </TabsContent>
          ))}
        </Tabs>,
      );
    }
    case "Modal": {
      const open = runtime.ui[`modal:${id}`] === "1";
      return wrap(
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {child(prop(props, "trigger"), base, "trigger")}
            <Button type="button" size="xs" variant="ghost" aria-expanded={open} onClick={() => runtime.setUi(`modal:${id}`, open ? "0" : "1")}>
              {open ? "Hide details" : "Show details"}
            </Button>
          </div>
          {open ? <div className="rounded-md border border-border p-2">{child(prop(props, "content"), base, "content")}</div> : null}
        </div>,
      );
    }
    case "Button": {
      const content = child(prop(props, "child"), base, "label") ?? accessibleName ?? "Button";
      const mcpPlan = planA2uiMcpAction(prop(props, "action"), context, { catalogIds: [runtime.surface.catalogId, component.catalogId], boundServer: runtime.mcp?.serverName ?? null });
      return wrap(
        mcpPlan ? (
          <A2uiMcpButton id={id} props={props} context={context} runtime={runtime} plan={mcpPlan}>
            {content}
          </A2uiMcpButton>
        ) : (
          <A2uiButton id={id} props={props} context={context} runtime={runtime}>
            {content}
          </A2uiButton>
        ),
      );
    }
    case "TextField": {
      const variant = prop(props, "variant");
      const value = resolveA2uiString(prop(props, "value"), context);
      const regex = typeof prop(props, "validationRegexp") === "string" ? safeA2uiRegex(prop(props, "validationRegexp") as string) : null;
      const invalidFormat = Boolean(value && regex && !regex.test(value));
      const messages = invalidFormat ? [...failing, "This does not match the expected format."] : failing;
      const onChange = (text: string) => pointer && runtime.setValue(pointer, text.slice(0, 2_000));
      return wrap(
        <div className="flex min-w-0 flex-col gap-1">
          <label htmlFor={controlId} className="text-ui-caption">
            {label || accessibleName || "Text"}
          </label>
          {variant === "longText" ? (
            <textarea id={controlId} className={cn(inputVariants(), "h-auto min-h-16 py-1")} value={value} readOnly={!pointer} aria-invalid={messages.length > 0} onChange={(event) => onChange(event.target.value)} />
          ) : (
            <Input
              id={controlId}
              type={variant === "number" ? "number" : variant === "obscured" ? "password" : "text"}
              value={value}
              readOnly={!pointer}
              aria-invalid={messages.length > 0}
              autoComplete="off"
              onChange={(event) => onChange(event.target.value)}
            />
          )}
          <ChecksList messages={messages} />
        </div>,
      );
    }
    case "CheckBox": {
      const checked = resolveA2uiBoolean(prop(props, "value"), context);
      return wrap(
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <Checkbox id={controlId} checked={checked} disabled={!pointer} onCheckedChange={(next) => pointer && runtime.setValue(pointer, next === true)} />
            <label htmlFor={controlId} className="text-ui-base">
              {label || accessibleName || "Option"}
            </label>
          </div>
          <ChecksList messages={failing} />
        </div>,
      );
    }
    case "ChoicePicker": {
      const options = Array.isArray(prop(props, "options"))
        ? (prop(props, "options") as unknown[]).filter((option): option is { label: unknown; value: string } => isA2uiRecord(option) && typeof option.value === "string").slice(0, 50)
        : [];
      const current = resolveA2uiDynamic(prop(props, "value"), context);
      const selected = new Set(Array.isArray(current) ? current.filter((item): item is string => typeof item === "string") : []);
      const multiple = prop(props, "variant") === "multipleSelection";
      const filter = (runtime.ui[`filter:${id}`] ?? "").toLowerCase();
      const visible = options.filter((option) => !filter || resolveA2uiString(option.label, context).toLowerCase().includes(filter));
      const choose = (value: string, on: boolean) => {
        if (!pointer) return;
        if (!multiple) return runtime.setValue(pointer, on ? [value] : []);
        const next = new Set(selected);
        if (on) next.add(value);
        else next.delete(value);
        runtime.setValue(pointer, options.map((option) => option.value).filter((item) => next.has(item)));
      };
      return wrap(
        <fieldset className="flex min-w-0 flex-col gap-1">
          <legend className="text-ui-caption">{label || accessibleName || "Choose"}</legend>
          {prop(props, "filterable") === true ? (
            <Input aria-label={`Filter ${label || "options"}`} value={runtime.ui[`filter:${id}`] ?? ""} onChange={(event) => runtime.setUi(`filter:${id}`, event.target.value.slice(0, 100))} />
          ) : null}
          <div className={cn("flex gap-x-4 gap-y-1", prop(props, "displayStyle") === "chips" ? "flex-row flex-wrap" : "flex-col")}>
            {visible.map((option) => (
              <label key={option.value} className="flex items-center gap-2 text-ui-base">
                <input
                  type={multiple ? "checkbox" : "radio"}
                  name={controlId}
                  className="size-4 accent-primary"
                  checked={selected.has(option.value)}
                  disabled={!pointer}
                  onChange={(event) => choose(option.value, event.target.checked)}
                />
                {resolveA2uiString(option.label, context) || option.value}
              </label>
            ))}
          </div>
          <ChecksList messages={failing} />
        </fieldset>,
      );
    }
    case "Slider": {
      const min = resolveA2uiNumber(prop(props, "min"), context) ?? 0;
      const max = resolveA2uiNumber(prop(props, "max"), context) ?? 100;
      const value = Math.min(max, Math.max(min, resolveA2uiNumber(prop(props, "value"), context) ?? min));
      return wrap(
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex items-baseline justify-between gap-2">
            <label htmlFor={controlId} className="text-ui-caption">
              {label || accessibleName || "Value"}
            </label>
            <output htmlFor={controlId} className="text-ui-caption font-medium tabular-nums">
              {value}
            </output>
          </div>
          <input
            id={controlId}
            type="range"
            className="h-5 w-full accent-primary"
            min={min}
            max={max > min ? max : min + 1}
            value={value}
            disabled={!pointer}
            onChange={(event) => pointer && runtime.setValue(pointer, Number(event.target.value))}
          />
          <ChecksList messages={failing} />
        </div>,
      );
    }
    case "DateTimeInput": {
      const date = prop(props, "enableDate") === true;
      const time = prop(props, "enableTime") === true;
      const type = date && time ? "datetime-local" : time ? "time" : "date";
      const value = resolveA2uiString(prop(props, "value"), context);
      return wrap(
        <div className="flex min-w-0 flex-col gap-1">
          <label htmlFor={controlId} className="text-ui-caption">
            {label || accessibleName || "Date"}
          </label>
          <Input
            id={controlId}
            type={type}
            value={value.slice(0, type === "date" ? 10 : 16)}
            min={resolveA2uiString(prop(props, "min"), context) || undefined}
            max={resolveA2uiString(prop(props, "max"), context) || undefined}
            readOnly={!pointer}
            onChange={(event) => pointer && runtime.setValue(pointer, event.target.value)}
          />
          <ChecksList messages={failing} />
        </div>,
      );
    }
  }
}
