// Effective drop-target controller for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only picks the
// read-only or editable controller; no pane state is written.
export interface EffectiveDropTargetControllerInput<TController> {
  readOnly: boolean;
  readOnlyDropTargetController: TController;
  dropTargetController: TController;
}

export function resolveEffectiveDropTargetController<TController>({ readOnly, readOnlyDropTargetController, dropTargetController }: EffectiveDropTargetControllerInput<TController>) {
  const effectiveDropTargetController = readOnly
    ? readOnlyDropTargetController
    : dropTargetController;
  return { effectiveDropTargetController };
}
