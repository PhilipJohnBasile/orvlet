/**
 * Session Context Resume Return to supply door.
 *
 * pressed Resume It will really start a motor, so the gray is not in the way to leave any one of the motor
 * (create-workflow Rendering) and rounding summary card ( ConversationWorkflowDigests)All of them are “not present”
 * As the button's door control, so just write down this supply point on
 * the session and the two buttons disappear together — no need for ash
 * transmitted into the leaf components. Run details of the panel go is
 * your own sendCommand, there is another gate of equality.
 *
 * Read-only session (shared read-only timeline) is not provided Resume, This rule remains unchanged.
 *
 * already existing run Rendering as usual: card, summary, run Panels and products are a lot, just not moving.
 */
export function resolveWorkflowResumeHandler<THandler>(options: {
  readOnly: boolean | undefined;
  /** Not-ready is false: unknown is not available (fail-closed). */
  dynamicWorkflowEnabled: boolean;
  handler: THandler;
}): THandler | undefined {
  if (options.readOnly === true) return undefined;
  if (!options.dynamicWorkflowEnabled) return undefined;
  return options.handler;
}
