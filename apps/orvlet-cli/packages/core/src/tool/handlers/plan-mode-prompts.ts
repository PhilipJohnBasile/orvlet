// ============================================================
// Plan Mode Tool Provider Prompts
// ============================================================

export function createEnterPlanModeProviderDescription(options: {
  embeddedSearchEnabled?: boolean;
} = {}): string {
  const explorationTools = options.embeddedSearchEnabled
    ? "`find`/Glob, `grep`/Grep, and Read"
    : "Glob, Grep, and Read";

  return `Switch into read-only planning mode before starting non-trivial engineering work so you can inspect the repository and agree on a design with the user before making edits.

## When to enter plan mode

Call EnterPlanMode whenever the task involves meaningful design or coordination:

1. **New capabilities**: Adding a feature whose placement, API shape, or edge cases need design (e.g., adding export filters or a settings workflow).
2. **Multiple viable designs**: Choosing among architectures, storage backends, or concurrency models.
3. **Behavioral changes**: Altering existing contracts, protocols, or user flows across modules.
4. **Multi-file refactors**: Changes expected to span more than a couple of files.
5. **Open-ended requests**: Goals that require profiling or codebase investigation before scoping edits.
6. **Trade-offs the user should pick**: Prefer entering plan mode to gather concrete context before presenting options via AskUserQuestion.

## When to skip plan mode

Stay in normal mode for quick, unambiguous edits:
- Typo fixes, minor bug patches, or one-function changes with clear instructions.
- Pure codebase Q&A or read-only investigation (use read/search tools or an Explore subagent instead).

## Workflow inside plan mode

1. Inspect relevant code with ${explorationTools}.
2. Trace existing conventions and boundaries.
3. Draft a concrete implementation plan.
4. Clarify open questions with AskUserQuestion if needed.
5. Submit the plan for approval by calling ExitPlanMode.

## Notes

- Entering plan mode asks the user to confirm the mode switch.
- When unsure whether a change is large enough, prefer planning first to avoid rework.
`;
}

export const ENTER_PLAN_MODE_PROVIDER_DESCRIPTION = createEnterPlanModeProviderDescription();

export const EXIT_PLAN_MODE_MODEL_INSTRUCTIONS = [
  `Submit your completed implementation plan for user review and leave plan mode.

## How ExitPlanMode works
- Finish exploring the repository and finalize the full plan before calling this tool.
- Pass the complete plan text in the required \`plan\` field; Orvlet renders that text directly to the user for approval before implementation starts.
- Structure the implementation steps as a Markdown task checklist (\`- [ ] Add parser validation\`). Users can adjust items before approving, and approved steps become your TodoWrite checklist.

## Applicability
Use ExitPlanMode only when you are proposing code-editing or implementation steps. Do not invoke it for read-only investigation or explanatory answers.

## Before calling
Resolve open requirement questions with AskUserQuestion first, then call ExitPlanMode to request sign-off. Never ask in plain text or via AskUserQuestion whether the user approves the plan—calling ExitPlanMode is the approval mechanism.
`,
] as const;
