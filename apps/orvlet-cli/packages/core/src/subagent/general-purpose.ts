import { promptTemplateDefault } from "@orvlet/shared/prompt-templates";
// ============================================================
// General Purpose Subagent Definition
// ============================================================

export const GENERAL_PURPOSE_AGENT_TYPE = "general-purpose" as const;

// The editable default lives in @orvlet/shared/prompt-templates (specs/prompt-templates.md).
export function buildGeneralPurposeSystemPrompt(override?: string): string {
  return override?.trim() ? override : promptTemplateDefault("subagent_general_purpose");
}
