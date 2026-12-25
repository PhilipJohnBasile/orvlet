// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Window-local request to start a template slot session in the focused composer
// (specs/prompt-template-slots.md). The composer's plugin answers; nothing is stored.
import type { ParsedTemplate } from "@orvlet/shared/prompt-template-slots";

type BeginListener = (template: ParsedTemplate) => boolean;

const listeners = new Set<BeginListener>();

export function onBeginTemplateSlotsRequest(listener: BeginListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** True when a composer took the template (the last focused composer answers; the others decline). */
export function requestBeginTemplateSlots(template: ParsedTemplate): boolean {
  let handled = false;
  for (const listener of [...listeners]) {
    if (listener(template)) handled = true;
  }
  return handled;
}
