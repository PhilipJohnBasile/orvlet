export type AutomationEditDirtyField =
  | "title"
  | "prompt"
  | "outputSchema"
  | "schedule"
  | "mode"
  | "thoughtLevel"
  | "model"
  | "budget"
  | "catchUp";

export type AutomationEditFieldSignatures = Record<AutomationEditDirtyField, string>;

/** Just compare the fields that the user actually operated, and avoid the system after the form initialization to be unified as modified. */
export function resolveChangedAutomationEditFields(params: {
  touchedFields: ReadonlySet<AutomationEditDirtyField>;
  current: AutomationEditFieldSignatures;
  baseline: Partial<AutomationEditFieldSignatures>;
}): AutomationEditDirtyField[] {
  return [...params.touchedFields].filter(
    (field) =>
      params.baseline[field] !== undefined && params.current[field] !== params.baseline[field],
  );
}
