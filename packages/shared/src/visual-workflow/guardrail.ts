// ============================================================
// Visual workflow graphs (specs/visual-workflow-editor.md)
// ============================================================
// Custom guardrails: rule validation and evaluation. The compiled script evaluates the same rules
// (compile.ts), and the preview calls these functions (preview.ts). Pure.

import {
  VISUAL_WORKFLOW_MAX_GUARDRAIL_TERM,
  VISUAL_WORKFLOW_MAX_GUARDRAIL_TERMS,
  type VisualWorkflowGraphIssue,
  type VisualWorkflowGuardrailNode,
} from "./schema.js";

/** Problems with one guardrail's own fields; its text's references are checked with the graph. */
export function guardrailNodeIssues(node: VisualWorkflowGuardrailNode): VisualWorkflowGraphIssue[] {
  const issues: VisualWorkflowGraphIssue[] = [];
  const push = (issue: VisualWorkflowGraphIssue): void => {
    issues.push(issue);
  };
  if (node.input.trim() === "") {
    push({
      code: "missing_guardrail_input",
      nodeId: node.id,
      message: `Enter the text the guardrail "${node.title}" checks, built from run arguments or earlier step results.`,
    });
  }
  if (node.blockedTerms.length === 0 && node.requiredTerms.length === 0 && node.maxCharacters === undefined) {
    push({
      code: "guardrail_without_rules",
      nodeId: node.id,
      message: `Give the guardrail "${node.title}" at least one rule: a blocked term, a required term or a length limit.`,
    });
  }
  const terms = [node.blockedTerms, node.requiredTerms];
  if (
    terms.some(
      (list) =>
        list.length > VISUAL_WORKFLOW_MAX_GUARDRAIL_TERMS ||
        list.some((term) => term.trim() === "" || term.length > VISUAL_WORKFLOW_MAX_GUARDRAIL_TERM),
    )
  ) {
    push({
      code: "invalid_guardrail_terms",
      nodeId: node.id,
      message: `List at most ${VISUAL_WORKFLOW_MAX_GUARDRAIL_TERMS} blocked and ${VISUAL_WORKFLOW_MAX_GUARDRAIL_TERMS} required terms, each non-empty and at most ${VISUAL_WORKFLOW_MAX_GUARDRAIL_TERM} characters.`,
    });
  }
  return issues;
}

/**
 * The rules a guardrail breaks for this text, in rule order (blocked terms, required terms,
 * length). Empty means it passes. The compiled script evaluates exactly the same rules.
 */
export function visualWorkflowGuardrailViolations(node: VisualWorkflowGuardrailNode, text: string): string[] {
  const fold = (value: string): string => (node.caseSensitive === true ? value : value.toLowerCase());
  const subject = fold(text);
  const violations: string[] = [];
  for (const term of node.blockedTerms) {
    if (subject.includes(fold(term))) violations.push(guardrailBlockedMessage(term));
  }
  for (const term of node.requiredTerms) {
    if (!subject.includes(fold(term))) violations.push(guardrailRequiredMessage(term));
  }
  if (node.maxCharacters !== undefined && text.length > node.maxCharacters) {
    violations.push(guardrailLengthMessage(node.maxCharacters, text.length));
  }
  return violations;
}

export function guardrailBlockedMessage(term: string): string {
  return `contains the blocked term ${JSON.stringify(term)}`;
}
export function guardrailRequiredMessage(term: string): string {
  return `does not contain the required term ${JSON.stringify(term)}`;
}
export function guardrailLengthMessage(limit: number, length: number): string {
  return `is ${length} characters long, more than the limit of ${limit}`;
}
/** A guardrail step's summary, which later steps and decisions read. */
export function visualWorkflowGuardrailSummary(violations: readonly string[]): string {
  return violations.length === 0 ? "passed" : `failed: the text ${violations.join("; ")}`;
}
