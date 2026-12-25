// ============================================================
// Skills Section Builder
// ============================================================

import { ORVLET_OFFICIAL_PLUGIN_MARKETPLACE, type SkillLoadOutcome, type SkillMetadata } from "@orvlet/contracts";
import type { ContextSection } from "../types.js";
import { estimateTokens } from "../utils.js";

const DEFAULT_SKILL_METADATA_BUDGET = 20_000;
const MAX_DESCRIPTION_CHARS = 250;

interface SkillsSectionOptions {
  outcome: SkillLoadOutcome;
  metadataBudget?: number;
  /** Full instructions of the inline skills (specs/skill-on-demand-loading.md). */
  inlineText?: string;
}

export function buildSkillsSection(options: SkillsSectionOptions): ContextSection | null {
  if (options.outcome.skills.length === 0) {
    return null;
  }

  const catalog = buildSkillsContent(
    options.outcome.skills,
    options.metadataBudget ?? DEFAULT_SKILL_METADATA_BUDGET,
  );
  const content = options.inlineText ? `${catalog}\n\n${options.inlineText}` : catalog;

  return {
    name: "Skills",
    source: "skills",
    injectionTarget: "meta_user",
    cacheHint: "dynamic",
    chars: content.length,
    tokens: estimateTokens(content),
    content,
    preview: content.slice(0, 100),
  };
}

function buildSkillsContent(skills: SkillMetadata[], budget: number): string {
  const lines = [
    "The following skills are available for use with the Skill tool:",
    "",
  ];

  const sortedSkills = [...skills].sort((a, b) =>
    skillDisplayName(a).localeCompare(skillDisplayName(b)),
  );
  const skillLines = sortedSkills.map((skill) => formatSkillLine(skill, MAX_DESCRIPTION_CHARS));
  const full = [...lines, ...skillLines].join("\n");
  if (full.length <= budget) {
    return full;
  }

  const namesOnly = sortedSkills.map(
    (skill) => `- ${skillDisplayName(skill)}${bareAliasSuffix(skill)} (file: ${skill.path})`,
  );
  return [...lines, ...namesOnly].join("\n");
}

/** The bundled Orvlet guide skill (specs/orvlet-guide-skill.md). */
const ORVLET_GUIDE_SKILL = "orvlet-guide";
const OFFICIAL_GUIDE_PLUGIN_ID = `${ORVLET_GUIDE_SKILL}@${ORVLET_OFFICIAL_PLUGIN_MARKETPLACE}`;

/**
 * When the official bundled Orvlet guide skill is available, a system-prompt rule sends questions
 * about Orvlet itself to it: a real local model otherwise answers them from memory with invented
 * settings (row 1682 real-model runs, 2026-10-20). Only the official plugin's skill counts; a
 * project or user skill that borrows the name gets no rule.
 */
export function buildOrvletGuideRuleSection(outcome: SkillLoadOutcome): ContextSection | null {
  const guide = outcome.skills.find(
    (skill) =>
      skill.name === ORVLET_GUIDE_SKILL &&
      skill.qualifiedName === `${ORVLET_GUIDE_SKILL}:${ORVLET_GUIDE_SKILL}` &&
      skill.pluginId === OFFICIAL_GUIDE_PLUGIN_ID,
  );
  if (!guide) return null;
  const content = `\n# Questions about Orvlet\nWhen the user asks about Orvlet itself (how to do something in Orvlet, where an Orvlet setting is, what an Orvlet command or shortcut does, or whether Orvlet has a feature), your first action is to call the Skill tool with skill "${skillDisplayName(guide)}", then answer only from the bundled docs it points to. Never answer those questions from memory: your training data does not know Orvlet's settings.`;
  return {
    name: "Orvlet Guide",
    source: "skills",
    injectionTarget: "system",
    cacheHint: "stable",
    chars: content.length,
    tokens: estimateTokens(content),
    content,
    preview: content.slice(0, 100),
  };
}

function formatSkillLine(skill: SkillMetadata, maxDescriptionChars: number): string {
  const description = skill.whenToUse
    ? `${skill.description} - ${skill.whenToUse}`
    : skill.description;
  const trimmed =
    description.length > maxDescriptionChars
      ? `${description.slice(0, maxDescriptionChars - 1)}...`
      : description;
  return `- ${skillDisplayName(skill)}: ${trimmed}${bareAliasSuffix(skill)} (file: ${skill.path})`;
}

function skillDisplayName(skill: SkillMetadata): string {
  return skill.qualifiedName ?? skill.name;
}

function bareAliasSuffix(skill: SkillMetadata): string {
  return skill.qualifiedName && skill.qualifiedName !== skill.name
    ? ` (also loadable as ${skill.name})`
    : "";
}

/** The bundled design-gate workflow skills (specs/design-gate.md). */
const DESIGN_GATE_ROUTER_SKILL = "choosing-a-workflow";
const DESIGN_GATE_WORKFLOW_SKILL = "brainstorming";

/**
 * With the design gate on and the official bundled workflow skills available, a system-prompt rule makes a
 * feature, behavior change or bug fix start with the router skill: question rounds, a written design and no
 * source edits until the user accepts it. Only the official plugin's skills count.
 */
export function buildDesignGateRuleSection(outcome: SkillLoadOutcome): ContextSection | null {
  const official = (name: string) =>
    outcome.skills.find(
      (skill) =>
        skill.name === name &&
        skill.qualifiedName === `${ORVLET_GUIDE_SKILL}:${name}` &&
        skill.pluginId === OFFICIAL_GUIDE_PLUGIN_ID,
    );
  const router = official(DESIGN_GATE_ROUTER_SKILL);
  const workflow = official(DESIGN_GATE_WORKFLOW_SKILL);
  if (!router || !workflow) return null;
  const interview = official("starting-a-new-project");
  const projectRule = interview
    ? ` For a raw idea in an empty folder, after the router call the Skill tool with skill "${skillDisplayName(interview)}" before drafting or writing. Infer each section and ask the user to confirm or correct it with AskUserQuestion. Save settled sections incrementally to goal-and-requirements.md in the actual task workspace, keeping status draft until the user reviews and approves the complete document. Loading writing-specs alone does not run this interview. Never invent an absolute workspace path or write the entire inferred document before asking.`
    : "";
  const content = `\n# Design gate\nBefore you change what the product does (a new feature, a change in behavior or a bug fix, however small), or when the user brings a raw project idea in an empty folder, your first action is to call the Skill tool with skill "${skillDisplayName(router)}" and load the workflow it names using the Skill tool.${projectRule} For an existing product, the brainstorming workflow interviews the user about the change in rounds (what it is for first, then the technical choices, showing the alternatives you rejected and why), writes a short design note, and you edit no source files until the user accepts the design. A bug report is first classified as undocumented, documented wrongly, wrong only in the code, or really a feature. Typo, documentation-only, configuration-only and rename requests, questions and checks skip the gate.`;
  return {
    name: "Design gate",
    source: "skills",
    injectionTarget: "system",
    cacheHint: "stable",
    chars: content.length,
    tokens: estimateTokens(content),
    content,
    preview: content.slice(0, 100),
  };
}
