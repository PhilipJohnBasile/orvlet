/** English strings spoken to assistive technology (specs/keyboard-navigation.md, "Screen readers"). */
const accessibilityMessages: Record<string, string> = {
  "a11y.announce.approval": "Approval needed in {task}: {request}",
  "a11y.announce.question": "{task} is waiting for your answer",
  "a11y.announce.working": "{task} is working",
  "a11y.announce.plan": "Plan ready for review in {task}",
  "a11y.announce.finished": "{task} finished",
  "a11y.announce.stopped": "{task} stopped",
  "a11y.announce.failed": "{task} failed",
  "a11y.composer.label": "Message",
  "a11y.sidePane.toolbar": "Side pane",
  "a11y.sidePane.tabs": "Side pane tabs",
  "a11y.gitPane.source": "Changes to show",
  "a11y.taskRow.running": "Running",
  "a11y.taskRow.unread": "Unread",
  "a11y.taskRow.failed": "Failed",
  "a11y.taskRow.selected": "Selected",
};

export default accessibilityMessages;
