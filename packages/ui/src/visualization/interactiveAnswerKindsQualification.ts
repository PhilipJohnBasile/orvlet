// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Content checks of the row 1464 kinds corpus (specs/intelligent-answers.md, "Real-model
// qualification", kinds corpus): a map of given places, a selectable schematic, an illustrated
// stepper, a scene with given swatches, an image board of given files with a filter, and a form with
// a local action. Each check states why a card fails so a receipt is diagnosable. Pure: no I/O,
// network or React; imports stay relative because the runner loads this outside the UI package.
import type { AnswerComponent } from "./interactiveAnswer.js";
import { answerFieldNumbers, answerFormValues } from "./interactiveAnswerFormModel.js";
import { evaluateAnswerExpression } from "./interactiveAnswerPrimitives.js";

export type KindShapeCheck =
  /** Every named place is listed near its given coordinates, and the itinerary visits at least `itinerary`. */
  | { shape: "map"; places: ReadonlyArray<{ name: string; lat: number; lon: number }>; tolerance: number; itinerary: number }
  /** At least `min` parts, and every name matches some part label. */
  | { shape: "schematic"; min: number; names: readonly string[] }
  /** At least `min` stages naming every stage pattern in order, each highlighting parts; at least `parts` parts. */
  | { shape: "stepper"; min: number; stages: readonly string[]; parts: number }
  /** Every color is a swatch, and at least `regions` regions, one or more recolorable. */
  | { shape: "scene"; colors: readonly string[]; regions: number }
  /** Every source is an item's image, a filter offers every option, and every item is tagged with it. */
  | { shape: "board"; sources: readonly string[]; options: readonly string[] }
  /**
   * A numeric output equals `value` at the defaults and changes with the field matching `field`; the
   * form has a select and a toggle, and its follow-up action asks for `followUp`.
   */
  | { shape: "formAction"; value: number; tolerance: number; field: string; followUp: string };

const matches = (pattern: string, text: string) => new RegExp(pattern, "iu").test(text);

/** Why a card fails a kinds check; an empty list means it passes. */
export function gradeKindShape(component: AnswerComponent, check: KindShapeCheck): string[] {
  const reasons: string[] = [];
  switch (check.shape) {
    case "map": {
      if (component.type !== "places") return ["Not a places card."];
      for (const expected of check.places) {
        const place = component.places.find((candidate) => matches(expected.name, candidate.name));
        if (!place) reasons.push(`No place named like ${expected.name}.`);
        else if (place.lat === undefined || place.lon === undefined) reasons.push(`${place.name} has no coordinates.`);
        else if (Math.abs(place.lat - expected.lat) > check.tolerance || Math.abs(place.lon - expected.lon) > check.tolerance)
          reasons.push(`${place.name} is drawn at ${place.lat}, ${place.lon}, not near ${expected.lat}, ${expected.lon}.`);
      }
      if ((component.itinerary?.length ?? 0) < check.itinerary) reasons.push(`The itinerary visits ${component.itinerary?.length ?? 0} places; ${check.itinerary} expected.`);
      return reasons;
    }
    case "schematic": {
      if (component.type !== "diagram") return ["Not a diagram card."];
      if (component.parts.length < check.min) reasons.push(`${component.parts.length} parts; at least ${check.min} expected.`);
      for (const name of check.names) if (!component.parts.some((part) => matches(name, part.label))) reasons.push(`No part named like ${name}.`);
      return reasons;
    }
    case "stepper": {
      if (component.type !== "diagram") return ["Not a diagram card."];
      const stages = component.stages ?? [];
      if (stages.length < check.min) reasons.push(`${stages.length} stages; at least ${check.min} expected.`);
      if (component.parts.length < check.parts) reasons.push(`${component.parts.length} parts; at least ${check.parts} expected.`);
      let from = 0;
      for (const name of check.stages) {
        const index = stages.findIndex((stage, position) => position >= from && matches(name, `${stage.label} ${stage.text}`));
        if (index < 0) reasons.push(`No stage about ${name} in order.`);
        else from = index + 1;
      }
      return reasons;
    }
    case "scene": {
      if (component.type !== "scene") return ["Not a scene card."];
      const colors = component.swatches.map((swatch) => swatch.color.toUpperCase());
      for (const color of check.colors) if (!colors.includes(color.toUpperCase())) reasons.push(`No ${color} swatch.`);
      if (component.regions.length < check.regions) reasons.push(`${component.regions.length} regions; at least ${check.regions} expected.`);
      return reasons;
    }
    case "board": {
      if (component.type !== "board") return ["Not a board card."];
      const sources = component.items.map((item) => item.image.src);
      for (const source of check.sources) if (!sources.includes(source)) reasons.push(`No item shows ${source}.`);
      const filter = (component.filters ?? []).find((candidate) =>
        check.options.every((option) => candidate.options.some((entry) => entry.label.toLowerCase() === option.toLowerCase())),
      );
      if (!filter) reasons.push(`No filter offers ${check.options.join(" and ")}.`);
      else if (component.items.some((item) => item.tags?.[filter.id] === undefined)) reasons.push(`Some items are not tagged for the ${filter.label} filter.`);
      return reasons;
    }
    case "formAction": {
      if (component.type !== "form") return ["Not a form card."];
      const values = answerFormValues(component);
      const value = (stored: Record<string, unknown>) => {
        const numbers = answerFieldNumbers(component.fields, answerFormValues(component, stored));
        return component.outputs.map((output) => (output.expression === undefined ? null : evaluateAnswerExpression(output.expression, numbers)));
      };
      const defaults = value({});
      const field = component.fields.find((candidate) => candidate.kind === "range" && matches(check.field, `${candidate.id} ${candidate.label}`));
      const output = defaults.findIndex((result) => result !== null && Math.abs(result - check.value) <= check.tolerance);
      if (output < 0) reasons.push(`No numeric output equals ${check.value} at the defaults (${defaults.join(", ")}).`);
      if (!field || field.kind !== "range") reasons.push(`No range field for ${check.field}.`);
      else if (output >= 0) {
        const current = values[field.id] as number;
        const changed = current < field.max ? field.max : field.min;
        if (value({ [field.id]: changed })[output] === defaults[output]) reasons.push(`The output does not follow ${field.label}.`);
      }
      if (!component.fields.some((candidate) => candidate.kind === "select")) reasons.push("No select field.");
      if (!component.fields.some((candidate) => candidate.kind === "toggle")) reasons.push("No toggle field.");
      const followUp = `${component.followUp?.label ?? ""} ${component.followUp?.prompt ?? ""}`;
      if (!component.followUp || !matches(check.followUp, followUp)) reasons.push(`No follow-up action asking for ${check.followUp}.`);
      return reasons;
    }
  }
}
