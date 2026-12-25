// Guided problem triage (specs/problem-triage.md, row 3170). A local playbook the user's own agent
// follows: read this machine's Orvlet logs and settings, check what is known, propose fixes, draft a report.
// Pure text. Nothing is uploaded, and the agent is told to ask before it changes anything or posts anything.
export interface TriageFacts {
  appVersion?: string;
  platform?: string;
  /** The data folder, for example `~/.orvlet`. */
  dataRoot: string;
  /** A support bundle the user already exported (redacted by the app); read only. */
  supportBundlePath?: string;
}

export const TRIAGE_AGENTS = ["claude", "codex"] as const;
export type TriageAgent = (typeof TRIAGE_AGENTS)[number];

export function isTriageAgent(value: string): value is TriageAgent {
  return (TRIAGE_AGENTS as readonly string[]).includes(value);
}

export function buildTriagePlaybook(facts: TriageFacts): string {
  const lines = [
    "You are helping me triage a problem with Orvlet, a local desktop app for coding agents. Work on this machine only.",
    "",
    "Context",
    `- App version: ${facts.appVersion?.trim() || "unknown"}; platform: ${facts.platform?.trim() || "unknown"}.`,
    `- Orvlet data folder: ${facts.dataRoot} (logs under logs/, settings under v2/). Read these files; do not modify them.`,
    facts.supportBundlePath ? `- A redacted support bundle I exported: ${facts.supportBundlePath} (read only).` : "- No support bundle was exported. If one helps, tell me to use Help > Troubleshooting > Export support bundle.",
    "",
    "Steps",
    "1. Ask me what went wrong and what I expected, one question at a time.",
    "2. Read the newest logs and the relevant settings (read only). Quote the lines that matter.",
    "3. Look for known causes: an old build, a missing local model, a blocked permission, a full disk, a stale agent process.",
    "4. Propose fixes in order of risk. Explain each one.",
    "5. Draft an issue report (what happened, steps, version, relevant redacted log lines) as text for me to read.",
    "",
    "Rules",
    "- Ask me before you run any command that changes something, and before you apply any fix.",
    "- Never post, send or upload anything, and never create an issue yourself. I will do that if I choose.",
    "- Do not read or print secrets, tokens or private conversation content; redact them if they appear in a log.",
  ];
  return lines.join("\n");
}

/** Command and arguments that start the user's agent with the playbook as its first message. */
export function triageAgentCommand(agent: TriageAgent, playbook: string, model?: string): { command: string; args: string[] } {
  const modelArgs = model?.trim() ? ["--model", model.trim()] : [];
  return { command: agent, args: [...modelArgs, playbook] };
}
