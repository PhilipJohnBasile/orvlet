// The VegaChart component of the vegachart catalog (specs/a2ui-surfaces.md, "The vegachart catalog"):
// drawn through Orvlet's validated Vega-Lite subset; a spec outside it shows a named placeholder.
// The typed catalog entry owns the catalog id, the component name and the required `spec` property.
// Vega itself and remote data are never loaded.
import {
  a2uiCatalogSupportsComponent,
  isA2uiRecord,
  readA2uiVegaChartProps,
  resolveA2uiDynamic,
  type A2uiEvalContext,
} from "@orvlet/shared/a2ui";
import { ChartBlock } from "@/visualization/ChartBlock.js";
import { parseChartSpec } from "@/visualization/chartSpec.js";
import { Placeholder } from "./A2uiParts.js";

function isDynamic(value: Record<string, unknown>): boolean {
  return (typeof value.path === "string" && Object.keys(value).length === 1) || typeof value.call === "string";
}

/** The spec as JSON text: a literal object or string, or what a binding or function resolves to. */
function specText(raw: unknown, context: A2uiEvalContext): string | null {
  const value = isA2uiRecord(raw) && !isDynamic(raw) ? raw : resolveA2uiDynamic(raw, context);
  if (typeof value === "string") return value;
  return isA2uiRecord(value) ? JSON.stringify(value) : null;
}

export function A2uiVegaChart({ catalogId, spec, context }: { catalogId: string; spec: unknown; context: A2uiEvalContext }) {
  if (!a2uiCatalogSupportsComponent(catalogId, "VegaChart"))
    return <Placeholder>VegaChart needs the vegachart catalog.</Placeholder>;
  const contract = readA2uiVegaChartProps({ spec });
  if (!contract.ok) return <Placeholder>VegaChart is not shown: {contract.reason}.</Placeholder>;
  const text = specText(contract.spec, context);
  if (text === null) return <Placeholder>VegaChart is not shown: it needs a spec object or JSON text.</Placeholder>;
  const parsed = parseChartSpec(text.trim());
  if (!parsed.ok) return <Placeholder>VegaChart is not shown: {parsed.error}</Placeholder>;
  return <ChartBlock source={text} className="rounded-md border border-border" />;
}
