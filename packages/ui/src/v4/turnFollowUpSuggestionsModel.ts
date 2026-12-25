export interface TurnFollowUpSuggestion {
  id: string;
  label: string;
  prompt: string;
}

export interface DeriveTurnFollowUpInput {
  assistantText: string;
  hasFileChanges: boolean;
  isFailed?: boolean;
}

export function deriveTurnFollowUpSuggestions({
  assistantText,
  hasFileChanges,
  isFailed = false,
}: DeriveTurnFollowUpInput): TurnFollowUpSuggestion[] {
  const trimmed = assistantText.trim();
  if (trimmed.length < 24 && !hasFileChanges && !isFailed) {
    return [];
  }

  if (isFailed) {
    return [
      {
        id: "diagnose-failure",
        label: "Diagnose root cause",
        prompt: "Inspect the error from the last turn, explain the root cause, and propose a targeted fix.",
      },
      {
        id: "retry-safe",
        label: "Try a safer approach",
        prompt: "Propose a smaller, verifiable step to recover from the last failure.",
      },
    ];
  }

  const lower = trimmed.toLowerCase();
  const mentionsTests = /\b(test|vitest|jest|pytest|cargo test|unit test|spec)\b/.test(lower);
  const mentionsPlan = /\b(plan|step 1|steps:|proposal|approach)\b/.test(lower);
  const mentionsCodeBlock = trimmed.includes("```");

  if (hasFileChanges) {
    const suggestions: TurnFollowUpSuggestion[] = [];
    if (!mentionsTests) {
      suggestions.push({
        id: "run-tests",
        label: "Run the test suite",
        prompt: "Run the relevant tests and type checks for these changes and fix any failures.",
      });
    } else {
      suggestions.push({
        id: "add-edge-tests",
        label: "Add edge-case tests",
        prompt: "Add focused unit tests covering edge cases for the changes you just made.",
      });
    }
    suggestions.push({
      id: "review-edge-cases",
      label: "Review edge cases",
      prompt: "Review the diff for edge cases, regressions, or missing error handling.",
    });
    suggestions.push({
      id: "summarize-diff",
      label: "Summarize changes for PR",
      prompt: "Write a concise PR summary describing what changed and how it was verified.",
    });
    return suggestions;
  }

  if (mentionsPlan) {
    return [
      {
        id: "implement-plan",
        label: "Implement this plan",
        prompt: "Proceed with implementing this plan step by step and verify the changes.",
      },
      {
        id: "check-risks",
        label: "Check risks & trade-offs",
        prompt: "Highlight the main risks, edge cases, or simpler alternatives to this plan.",
      },
    ];
  }

  if (mentionsCodeBlock) {
    return [
      {
        id: "apply-code",
        label: "Apply to codebase",
        prompt: "Apply this change cleanly in the repository and verify it builds.",
      },
      {
        id: "review-edge-cases",
        label: "Check edge cases",
        prompt: "Check this solution for edge cases and potential performance issues.",
      },
    ];
  }

  return [
    {
      id: "next-concrete-step",
      label: "Give a concrete example",
      prompt: "Show a concrete, minimal example applying this to the current workspace.",
    },
    {
      id: "check-edge-cases",
      label: "Review edge cases",
      prompt: "What are the main edge cases or gotchas to watch out for here?",
    },
  ];
}
