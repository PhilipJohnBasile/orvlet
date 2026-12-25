// A2UI refusals for the local card-refusal log (row 1954, specs/intelligent-answers.md "Local
// refusal log"). Pure: it reads an already-parsed A2UI document and names the parts Orvlet does
// not draw. Paths and component names only; no record content is kept.
import {
  isA2uiRecord,
  isRenderedA2uiComponent,
  readA2uiVegaChartProps,
  type A2uiDocument,
  type A2uiSurface,
} from "@orvlet/shared/a2ui";
import { parseChartSpec } from "@/visualization/chartSpec.js";

export interface A2uiRefusal {
  cardType: string;
  firstFieldPath: string;
}

function specText(raw: unknown): string | null {
  if (typeof raw === "string") return raw;
  return isA2uiRecord(raw) ? JSON.stringify(raw) : null;
}

function vegaChartRefusal(
  surface: A2uiSurface,
  componentId: string,
  props: Record<string, unknown>,
): A2uiRefusal | null {
  const contract = readA2uiVegaChartProps(props);
  // A dynamic binding (.path/.call) is resolved at render time; only literal specs are checked here.
  if (!contract.ok || (isA2uiRecord(contract.spec) && typeof contract.spec.path === "string")) {
    return null;
  }
  const text = specText(contract.spec);
  if (text === null) return null;
  const parsed = parseChartSpec(text.trim());
  return parsed.ok
    ? null
    : { cardType: "a2ui/VegaChart", firstFieldPath: `${surface.surfaceId}/${componentId}/spec` };
}

/** Every part of the document that Orvlet refuses to draw, as log entries would name them. */
export function collectA2uiRefusals(document: A2uiDocument): A2uiRefusal[] {
  const refusals: A2uiRefusal[] = [];
  for (const note of document.notes) {
    refusals.push({
      cardType: "a2ui",
      firstFieldPath: note.index === null ? "messages" : `messages[${note.index}]`,
    });
  }
  for (const surface of document.surfaces) {
    if (!surface.catalogSupported) {
      refusals.push({ cardType: "a2ui", firstFieldPath: `${surface.surfaceId}/catalog` });
      continue;
    }
    for (const component of surface.components.values()) {
      if (!isRenderedA2uiComponent(component.component)) {
        refusals.push({
          cardType: `a2ui/${component.component}`.slice(0, 40),
          firstFieldPath: `${surface.surfaceId}/${component.id}`,
        });
        continue;
      }
      if (component.component === "VegaChart") {
        const refusal = vegaChartRefusal(surface, component.id, component.props);
        if (refusal) refusals.push(refusal);
      }
    }
  }
  return refusals;
}
