import type { PermissionUpdate } from "@orvlet/contracts";
import { webFetchRuleSubjects } from "../../permission/rule-matching.js";

const PROJECT_RULE_INPUT_KEYS = ["command", "url", "file_path", "notebook_path", "path", "pattern"] as const;

export function buildDefaultPermissionUpdates(
  toolName: string,
  input: unknown,
): PermissionUpdate[] {
  if (toolName === "WebFetch") {
    const url = stringField(input, "url");
    const domainRule = url ? webFetchRuleSubjects(url)[0] : undefined;
    if (!domainRule) return [];
    return [
      {
        behavior: "allow",
        rules: [{ toolName, ruleContent: domainRule }],
        type: "addRules",
      },
    ];
  }

  const ruleContent = ruleContentFromInput(input);
  return [
    {
      behavior: "allow",
      rules: [
        {
          toolName,
          ...(ruleContent ? { ruleContent } : {}),
        },
      ],
      type: "addRules",
    },
  ];
}

function stringField(input: unknown, key: string): string | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function ruleContentFromInput(input: unknown): string | undefined {
  if (typeof input === "string" && input.trim().length > 0) return input;
  if (typeof input !== "object" || input === null) return undefined;
  const record = input as Record<string, unknown>;
  for (const key of PROJECT_RULE_INPUT_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}
