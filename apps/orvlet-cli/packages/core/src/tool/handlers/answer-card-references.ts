// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Reference checks of the AnswerCard tool for the row 1464 card kinds (specs/intelligent-answers.md,
// "Constrained card generation"). A schema-constrained decoder guarantees the shape of a card but not
// that its ids are unique or that a reference names a listed id; these are the commonest mistakes of
// small models. Each check returns the first problem with the ids the model could have named, so a
// refused call can be corrected. The desktop's strict parser stays the authority on what renders.

type Record_ = Record<string, unknown>;

const isRecord = (value: unknown): value is Record_ => typeof value === "object" && value !== null && !Array.isArray(value);
const list = (value: unknown): Record_[] => (Array.isArray(value) ? value.filter(isRecord) : []);
const idOf = (value: Record_): string | null => (typeof value.id === "string" ? value.id : null);
const named = (ids: readonly string[]) => (ids.length ? ids.join(", ") : "none listed");

function duplicateId(path: string, items: Record_[]): string | null {
  const seen = new Set<string>();
  for (const [index, item] of items.entries()) {
    const id = idOf(item);
    if (id === null) continue;
    if (seen.has(id)) return `${path}.${index}.id ${JSON.stringify(id)} is used twice; every id must be unique.`;
    seen.add(id);
  }
  return null;
}

function unknownReference(path: string, value: unknown, ids: readonly string[], what: string): string | null {
  return typeof value === "string" && !ids.includes(value)
    ? `${path} is ${JSON.stringify(value)}, which is not a listed ${what} id (${named(ids)}).`
    : null;
}

function placesIssue(card: Record_): string | null {
  const places = list(card.places);
  const groups = list(card.groups);
  const placeIds = places.flatMap((place) => idOf(place) ?? []);
  const groupIds = groups.flatMap((group) => idOf(group) ?? []);
  const duplicate = duplicateId("places", places) ?? duplicateId("groups", groups);
  if (duplicate) return duplicate;
  for (const [index, place] of places.entries()) {
    if ((place.lat === undefined) !== (place.lon === undefined)) return `places.${index} needs both lat and lon, or neither.`;
    const group = unknownReference(`places.${index}.group`, place.group, groupIds, "group");
    if (group) return group;
  }
  const itinerary = Array.isArray(card.itinerary) ? card.itinerary : [];
  for (const [index, entry] of itinerary.entries()) {
    const issue = unknownReference(`itinerary.${index}`, entry, placeIds, "place");
    if (issue) return issue;
  }
  return null;
}

function diagramIssue(card: Record_): string | null {
  const parts = list(card.parts);
  const stages = list(card.stages);
  const partIds = parts.flatMap((part) => idOf(part) ?? []);
  const duplicate = duplicateId("parts", parts) ?? duplicateId("stages", stages);
  if (duplicate) return duplicate;
  for (const [index, stage] of stages.entries()) {
    for (const [position, part] of (Array.isArray(stage.parts) ? stage.parts : []).entries()) {
      const issue = unknownReference(`stages.${index}.parts.${position}`, part, partIds, "part");
      if (issue) return issue;
    }
  }
  return null;
}

function sceneIssue(card: Record_): string | null {
  return duplicateId("regions", list(card.regions)) ?? duplicateId("swatches", list(card.swatches));
}

function boardIssue(card: Record_): string | null {
  const filters = list(card.filters);
  const items = list(card.items);
  const duplicate = duplicateId("filters", filters) ?? duplicateId("items", items);
  if (duplicate) return duplicate;
  const options = new Map(
    filters.flatMap((filter) => {
      const id = idOf(filter);
      return id === null ? [] : [[id, list(filter.options).flatMap((option) => (typeof option.label === "string" ? [option.label] : []))] as const];
    }),
  );
  for (const [index, item] of items.entries()) {
    if (!isRecord(item.tags)) continue;
    for (const [filter, value] of Object.entries(item.tags)) {
      const labels = options.get(filter);
      if (!labels) return `items.${index}.tags names the filter ${JSON.stringify(filter)}, which is not a listed filter id (${named([...options.keys()])}).`;
      for (const label of Array.isArray(value) ? value : [value]) {
        if (typeof label === "string" && !labels.includes(label))
          return `items.${index}.tags.${filter} is ${JSON.stringify(label)}, which is not an option of that filter (${named(labels)}).`;
      }
    }
  }
  return null;
}

function formIssue(card: Record_): string | null {
  const fields = list(card.fields);
  const duplicate = duplicateId("fields", fields);
  if (duplicate) return duplicate;
  const fieldIds = fields.flatMap((field) => idOf(field) ?? []);
  for (const [index, output] of list(card.outputs).entries()) {
    if ((output.template === undefined) === (output.expression === undefined))
      return `outputs.${index} needs exactly one of template or expression.`;
    if (typeof output.template === "string") {
      for (const match of output.template.matchAll(/\{([A-Za-z][A-Za-z0-9_-]*)\}/gu)) {
        const issue = unknownReference(`outputs.${index}.template placeholder`, match[1], fieldIds, "field");
        if (issue) return issue;
      }
    }
    if (isRecord(output.when)) {
      const issue = unknownReference(`outputs.${index}.when.field`, output.when.field, fieldIds, "field");
      if (issue) return issue;
    }
  }
  return null;
}

const CHECKS: Partial<Record<string, (card: Record_) => string | null>> = {
  places: placesIssue,
  diagram: diagramIssue,
  scene: sceneIssue,
  board: boardIssue,
  form: formIssue,
};

/** The first id or reference problem of a places, diagram, scene, board or form card, or null. */
export function answerCardReferenceIssue(card: Record_): string | null {
  const check = typeof card.type === "string" ? CHECKS[card.type] : undefined;
  return check ? check(card) : null;
}
