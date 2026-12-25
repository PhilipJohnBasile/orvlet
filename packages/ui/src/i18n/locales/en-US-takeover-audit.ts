/** English strings of per-action takeover and the replayable audit (specs/takeover-audit.md). */
const takeoverAuditMessages: Record<string, string> = {
  "takeover.title": "You have control",
  "takeover.agentHolds": "The agent has control",
  "takeover.takeControl": "Take control",
  "takeover.subtitle":
    "The agent is paused at this approval point. Do the step yourself, then hand control back; the agent continues where it stopped.",
  "takeover.agentPaused": "The agent will not act while you have control.",
  "takeover.handBack": "Hand control back",
  "takeover.recorded": "Every action decision is recorded for replay.",
  "takeover.stepTakenOver": "Step {number} of {total}: taken over by you",
  "takeover.stepTakenOverNoTotal": "Step {number}: taken over by you",
  "audit.title": "Action audit",
  "audit.empty": "No action decisions recorded yet.",
  "audit.entry.approve": "You approved {tool}",
  "audit.entry.deny": "You denied {tool}",
  "audit.entry.takeover": "You took control at step {number}",
  "audit.entry.handback": "You handed control back",
  "audit.entry.replay": "Replayed {tool} from the audit",
  "audit.export": "Export audit",
  "audit.replay": "Replay audit",
  "audit.saved": "Saved to {path}",
  "audit.replayed": "Replayed {count} recorded decisions",
  "audit.refused": "The audit was refused: {reason}",
};

export default takeoverAuditMessages;
