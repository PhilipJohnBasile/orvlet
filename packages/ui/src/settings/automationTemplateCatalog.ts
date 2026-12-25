import type { AutomationScheduledTemplateIconName } from "@/settings/AutomationScheduledTemplateIcon.js";

/**
 * Bundled, local automation starting points. Choosing one only prefills the normal create form;
 * nothing is scheduled until the user reviews and saves it. Prompts run in the automation's
 * selected workspace and are read-only by design so a template never changes a project on its own.
 */
export interface ScheduledAutomationTemplate {
  id: string;
  icon: AutomationScheduledTemplateIconName;
  title: string;
  description: string;
  prompt: string;
  /** Five-field cron that the automation editor can round-trip. */
  cronExpr: string;
  /**
   * Task mode the draft starts with; absent keeps the editor default. "plan" never approves an
   * edit and refuses tools that change files (specs/security-scan.md, "Scheduled scans").
   */
  mode?: "plan";
}

export const BUNDLED_AUTOMATION_TEMPLATES: readonly ScheduledAutomationTemplate[] = [
  {
    id: "daily-repository-summary",
    icon: "list",
    title: "Daily repository summary",
    description: "Every weekday morning, summarize what changed in this repository since yesterday.",
    prompt:
      "Summarize what changed in this repository since yesterday: commits on the current branch, the files with the most changes, and any TODO or FIXME comments that were added. Keep the report to a short bulleted list. Do not modify any files.",
    cronExpr: "0 9 * * 1-5",
  },
  {
    id: "weekly-dependency-check",
    icon: "activity",
    title: "Weekly dependency update check",
    description: "Every Monday, report outdated or deprecated dependencies without upgrading them.",
    prompt:
      "Check this project's dependency manifests (for example package.json, requirements.txt, go.mod, or Cargo.toml) for outdated or deprecated dependencies, using the project's own package manager in a read-only way. List each outdated package with its current and latest version, flag major-version and security-related updates, and suggest an upgrade order. Do not install, upgrade, or modify anything.",
    cronExpr: "0 10 * * 1",
  },
  {
    id: "daily-test-run",
    icon: "target",
    title: "Daily test run",
    description: "Every evening, run the test suite and summarize any failures.",
    prompt:
      "Run this project's test suite with the command the project documents (check the README, package scripts, Makefile, or CI configuration). Report how many tests passed and failed, list each failing test with its key error lines, and point to the most likely cause. Do not change code or tests.",
    cronExpr: "0 18 * * *",
  },
  {
    id: "weekly-todo-review",
    icon: "file",
    title: "Weekly TODO review",
    description: "Every Friday, collect TODO and FIXME comments into a prioritized list.",
    prompt:
      "Find the TODO, FIXME, and HACK comments in this repository. Group them by area, note which ones look stale or risky, and suggest the three most worthwhile to address next. Do not modify any files.",
    cronExpr: "0 16 * * 5",
  },
  {
    id: "daily-security-scan-new-findings",
    icon: "shield",
    title: "Daily security scan (new findings only)",
    description: "Every day, scan the whole repository and report only security findings that are not in the baseline.",
    // specs/security-scan.md, "Fingerprints and the baseline": the baseline is recorded only when
    // the user asks, so an unattended run never hides a finding on its own.
    prompt:
      "Run security_scan on the whole workspace with baseline .orvlet/security-baseline.json. Report only the new findings it lists, grouped by severity, with the file, line, rule, fingerprint and a one-line explanation of the risk and a suggested fix for each. Mention how many known, dismissed and resolved baseline entries the scan reported. If the baseline file does not exist yet, say so and suggest recording it with security_baseline after reviewing the findings. Do not modify any files and do not record the baseline.",
    cronExpr: "0 8 * * *",
    mode: "plan",
  },
  {
    id: "weekly-changelog-draft",
    icon: "git",
    title: "Weekly changelog draft",
    description: "Every Friday, draft release notes from commits merged during the week.",
    prompt:
      "Review commits merged on the current branch over the last seven days and draft concise, user-facing release notes grouped into Features, Fixes, and Internal changes. Note any breaking changes or migration steps. Do not modify any files.",
    cronExpr: "0 15 * * 5",
  },
];

export function materializeScheduledTemplateDraft(template: ScheduledAutomationTemplate): {
  templateId: string;
  title: string;
  cronExpr: string;
  prompt: string;
  mode?: "plan";
} {
  return {
    templateId: template.id,
    title: template.title,
    cronExpr: template.cronExpr,
    prompt: template.prompt,
    ...(template.mode ? { mode: template.mode } : {}),
  };
}
