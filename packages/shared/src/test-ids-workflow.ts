// Test ids related to the dynamic workflow.
// test-ids.ts has reached the oxlint max-lines limit (400), so the workflow group is split out;
// Still exported from @orvlet/shared, so consumer import paths are unchanged.

// The workflow has been retained in the GUI center.
export const TID_AUTOMATIONS_PAGE_TAB = "automations-page-tab";
export const TID_WORKFLOWS_LIST = "workflows-list";
export const TID_WORKFLOWS_EMPTY = "workflows-empty";
export const TID_WORKFLOWS_REFRESH = "workflows-refresh";
export const TID_WORKFLOWS_CREATE_VIA_CHAT = "workflows-create-via-chat";
export const TID_WORKFLOW_PROJECT_GROUP = "workflow-project-group";
export const TID_WORKFLOW_GLOBAL_GROUP = "workflow-global-group";
export const TID_WORKFLOW_CARD = "workflow-card";
export const TID_WORKFLOW_CARD_RUN = "workflow-card-run";
export const TID_WORKFLOW_CARD_MENU = "workflow-card-menu";
export const TID_WORKFLOW_ACTION_DELETE = "workflow-action-delete";
export const TID_WORKFLOW_LAUNCH_DIALOG = "workflow-launch-dialog";
export const TID_WORKFLOW_LAUNCH_ARG = "workflow-launch-arg";
export const TID_WORKFLOW_LAUNCH_TARGET = "workflow-launch-target";
export const TID_WORKFLOW_LAUNCH_SUBMIT = "workflow-launch-submit";
// Direct start: incoming window row error area. The session top bar is the usual end of the turn-run card.
export const TID_WORKFLOW_LAUNCH_ERROR = "workflow-launch-error";
// The turn-run post; the post = `${turnKey}-${toolCallId}`.
export const TID_CHAT_WORKFLOW_RUN_DIGEST = "workflow-run-digest";
export const TID_WORKFLOW_ACTION_MOVE = "workflow-action-move";
export const TID_WORKFLOW_MOVE_DIALOG = "workflow-move-dialog";
export const TID_WORKFLOW_MOVE_DIALOG_TARGET = "workflow-move-dialog-target";
export const TID_WORKFLOW_MOVE_DIALOG_SUBMIT = "workflow-move-dialog-submit";
export const TID_WORKFLOW_DETAIL = "workflow-detail";
export const TID_WORKFLOW_DETAIL_RUN = "workflow-detail-run";
export const TID_WORKFLOW_DETAIL_MENU = "workflow-detail-menu";
export const TID_WORKFLOW_DETAIL_TAB = "workflow-detail-tab";
export const TID_WORKFLOW_DETAIL_DESCRIPTION = "workflow-detail-description";
export const TID_WORKFLOW_DETAIL_WHEN_TO_USE = "workflow-detail-when-to-use";
export const TID_WORKFLOW_DETAIL_SCRIPT = "workflow-detail-script";
export const TID_WORKFLOW_META_SAVE = "workflow-meta-save";
export const TID_WORKFLOW_META_DISCARD = "workflow-meta-discard";
export const TID_WORKFLOW_RUN_ROW = "workflow-run-row";

// The four surfaces of the product.
//
// ⚠ Terminology: here an artifact is an `artifact.*` script's output **published to the user** (documents / markdown /
// Do not use the same-named term for `Scripture Top Return Value` inside the engine's `RunSettlement.artifact`.
//
// only **entry level**: four entry points here (region, card, tab root, chip): they are the e2e table's footer, used in both places, write once and reuse
// The literals are gradually moving: the version step area, each kind of original text, and the header animation keep their literals inside the component, along with the run details page
// The rest of the area (`workflow-run-questions`) keeps the same convention.
export const TID_WORKFLOW_ARTIFACTS_SECTION = "workflow-run-artifacts";
export const TID_WORKFLOW_ARTIFACTS_TOGGLE = "workflow-run-artifacts-toggle";
export const TID_WORKFLOW_ARTIFACT_CARD = "workflow-run-artifact-card";
/** The root of the `workflow-artifact` side panel tab. */
export const TID_WORKFLOW_ARTIFACT_PANE = "workflow-artifact-pane";
/** The "Recent Products" chip in the center (operation history) / details page. */
export const TID_WORKFLOW_ARTIFACT_CHIP = "workflow-run-artifact-chip";
/** The workflow artifact chip in the final notification line of the session, using an
 *  intentionally different id from the center's: the two come from different sources,
 *  so e2e can assert that "the chip that appeared in the notification line" is not
 *  "the chip that appeared in the history center". */
export const TID_CHAT_WORKFLOW_ARTIFACT_CHIP = "workflow-notification-artifact-chip";
