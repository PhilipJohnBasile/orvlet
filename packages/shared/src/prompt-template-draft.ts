// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Prompt template editor model (specs/prompt-template-editor.md): validation, the locks of an edit and
// the guard that blocks Save when the saved template could not be loaded. Pure; the Host's commands
// service stays the only writer of the files.
import type { CommandConfig } from "./command-types.js";

export const TEMPLATE_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/;
export const TEMPLATE_NAME_MIN = 1;
export const TEMPLATE_NAME_MAX = 50;
export const TEMPLATE_BODY_MAX_CHARS = 20_000;

export type TemplateScope = "global" | "project";

export type TemplateEditorMode =
  | { kind: "create" }
  /** `loaded` is false when reading the saved template failed; Save is then blocked. */
  | { kind: "edit"; loaded: boolean };

export interface TemplateDraft {
  name: string;
  scope: TemplateScope;
  description: string;
  argumentHint: string;
  body: string;
}

export interface TemplateDraftValidation {
  ok: boolean;
  nameError?: "length" | "characters";
  bodyError?: "required" | "tooLong";
  /** Why Save is blocked although the fields are valid. */
  blocked?: "load-failed";
}

/** Editing a saved template locks its name and scope (they are its file). */
export function templateEditorLocks(mode: TemplateEditorMode): { nameLocked: boolean; scopeLocked: boolean } {
  const locked = mode.kind === "edit";
  return { nameLocked: locked, scopeLocked: locked };
}

export function validateTemplateDraft(draft: TemplateDraft, mode: TemplateEditorMode): TemplateDraftValidation {
  const result: TemplateDraftValidation = { ok: true };
  const name = draft.name.trim();
  if (mode.kind === "create") {
    if (name.length < TEMPLATE_NAME_MIN || name.length > TEMPLATE_NAME_MAX) result.nameError = "length";
    else if (!TEMPLATE_NAME_PATTERN.test(name)) result.nameError = "characters";
  }
  if (!draft.body.trim()) result.bodyError = "required";
  else if (draft.body.length > TEMPLATE_BODY_MAX_CHARS) result.bodyError = "tooLong";
  if (mode.kind === "edit" && !mode.loaded) result.blocked = "load-failed";
  result.ok = !result.nameError && !result.bodyError && !result.blocked;
  return result;
}

/** The command config a valid draft saves; empty description and hint are left out. */
export function buildTemplateConfig(draft: TemplateDraft): CommandConfig {
  const description = draft.description.trim();
  const argumentHint = draft.argumentHint.trim();
  return {
    name: draft.name.trim().replace(/^\/+/, ""),
    prompt: draft.body.trim(),
    ...(description ? { description } : {}),
    ...(argumentHint ? { argumentHint } : {}),
  };
}

/** A file-safe name from the first words of a prompt: lowercase words joined by hyphens, at most 40 characters. */
export function suggestTemplateName(prompt: string): string {
  const words = prompt
    .toLowerCase()
    .replace(/[^a-z0-9\s-]+/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 4);
  const name = words.join("-").slice(0, 40).replace(/-+$/g, "");
  return name || "template";
}

/** An argument hint such as "[file] [scope]" for the highest $N and $ARGUMENTS used by a body. */
export function suggestArgumentHint(body: string): string {
  let highest = 0;
  for (const match of body.matchAll(/\$\{(\d+):-[^}]*\}|\$(\d+)/g)) {
    highest = Math.max(highest, Number(match[1] ?? match[2]));
  }
  if (highest > 0) return Array.from({ length: Math.min(highest, 9) }, (_, index) => `[arg${index + 1}]`).join(" ");
  return /\$ARGUMENTS|\$@/.test(body) ? "[arguments]" : "";
}
