// Plain-language text for a rejected `editAssistantMessage` command (specs/assistant-message-edit.md).
export function describeAssistantEditRejection(reasonCode: string | undefined): string {
  switch (reasonCode) {
    case "guard.assistantEditTurnActive":
      return "Wait for the running turn to finish, or stop it, before editing a message.";
    case "guard.assistantEditEmpty":
      return "The answer and the thinking text cannot be empty.";
    case "guard.assistantEditUnsupportedShape":
      return "This message has more than one answer or thinking block, so it cannot be edited as a whole.";
    case "guard.assistantEditNothingToEdit":
      return "This message has no text of that kind to edit.";
    case "guard.assistantEditTargetMissing":
    case "guard.actionUnavailable":
      return "This message can no longer be edited.";
    default:
      return "The message could not be edited.";
  }
}
