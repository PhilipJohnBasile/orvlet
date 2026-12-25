// Typed A2UI catalog entries (specs/a2ui-surfaces.md, "The vegachart catalog"). The catalog id and
// the VegaChart property name are Orvlet's own definition: no public A2UI vegachart catalog exists.
// Pure: no I/O, network or DOM.
import { A2UI_VEGACHART_CATALOG_ID, isA2uiVegachartCatalog } from "./types.js";
import { isA2uiRecord } from "./values.js";

export type A2uiCatalogPropKind = "chart-spec";

export interface A2uiCatalogPropContract {
  readonly name: string;
  readonly required: boolean;
  /** How the renderer validates the property; `chart-spec` means the Orvlet Vega-Lite subset. */
  readonly kind: A2uiCatalogPropKind;
  readonly description: string;
}

export interface A2uiCatalogComponentContract {
  readonly name: string;
  readonly props: readonly A2uiCatalogPropContract[];
}

export interface A2uiCatalogEntry {
  readonly id: string;
  readonly label: string;
  readonly components: readonly A2uiCatalogComponentContract[];
  /** The id-or-segment rule a catalog id is recognized by. */
  readonly matches: (catalogId: string) => boolean;
}

/**
 * The vegachart catalog: the basic catalog plus `VegaChart { spec }`. `spec` is required and is a
 * Vega-Lite object, JSON text or a data-model binding; the renderer validates the resolved value
 * through the same Orvlet chart subset as inline charts.
 */
export const A2UI_VEGACHART_CATALOG: A2uiCatalogEntry = Object.freeze({
  id: A2UI_VEGACHART_CATALOG_ID,
  label: "Orvlet vegachart catalog",
  components: Object.freeze([
    Object.freeze({
      name: "VegaChart",
      props: Object.freeze([
        Object.freeze({
          name: "spec",
          required: true,
          kind: "chart-spec" as const,
          description: "A Vega-Lite object, JSON text of one, or a binding/function that resolves to one.",
        }),
      ]),
    }),
  ]),
  matches: isA2uiVegachartCatalog,
});

const CATALOGS: readonly A2uiCatalogEntry[] = [A2UI_VEGACHART_CATALOG];

/** The typed entry for a catalog id, or null when Orvlet has no contract for it. */
export function a2uiCatalogEntry(catalogId: string): A2uiCatalogEntry | null {
  return CATALOGS.find((entry) => entry.matches(catalogId)) ?? null;
}

export function a2uiCatalogComponentContract(
  catalogId: string,
  componentName: string,
): A2uiCatalogComponentContract | null {
  return a2uiCatalogEntry(catalogId)?.components.find((component) => component.name === componentName) ?? null;
}

/** Whether the catalog (not merely the basic catalog) defines this component. */
export function a2uiCatalogSupportsComponent(catalogId: string, componentName: string): boolean {
  return a2uiCatalogComponentContract(catalogId, componentName) !== null;
}

export type A2uiVegaChartPropsResult =
  | { ok: true; spec: unknown }
  | { ok: false; reason: string };

/** The `spec` contract of `VegaChart`; missing or non-object/non-string values are refused by name. */
export function readA2uiVegaChartProps(props: Record<string, unknown>): A2uiVegaChartPropsResult {
  const contract = a2uiCatalogComponentContract(A2UI_VEGACHART_CATALOG.id, "VegaChart");
  const specContract = contract?.props.find((prop) => prop.name === "spec");
  if (!specContract || !Object.hasOwn(props, "spec")) {
    return { ok: false, reason: "it needs a spec object or JSON text" };
  }
  const spec = props.spec;
  if (typeof spec === "string" || isA2uiRecord(spec)) return { ok: true, spec };
  return { ok: false, reason: "it needs a spec object or JSON text" };
}
