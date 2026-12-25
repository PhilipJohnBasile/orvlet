// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Escape inside any Settings free-text field (specs/settings-text-inputs.md): the field returns to
// the value it had when it took focus, the key is consumed, so a dialog around the field does not
// close and nothing behind it reacts. Autosaving fields own their latest stored value.

const draftActions = new WeakMap<HTMLInputElement | HTMLTextAreaElement, () => void>();

export function registerSettingsDraftRevert(field: HTMLInputElement, revert: () => void) {
  draftActions.set(field, revert);
  return () => {
    if (draftActions.get(field) === revert) draftActions.delete(field);
  };
}

const TEXT_INPUT_TYPES = new Set(["", "text", "search", "url", "email", "tel", "number", "password"]);

export function isRevertableTextField(
  target: EventTarget | null,
): target is HTMLInputElement | HTMLTextAreaElement {
  if (!target || typeof (target as Element).tagName !== "string") return false;
  const element = target as HTMLInputElement | HTMLTextAreaElement;
  if (element.tagName === "TEXTAREA") return !element.readOnly && !element.disabled;
  if (element.tagName !== "INPUT") return false;
  return TEXT_INPUT_TYPES.has((element as HTMLInputElement).type) && !element.readOnly && !element.disabled;
}

function setNativeValue(element: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const prototype = Object.getPrototypeOf(element) as object;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  if (setter) setter.call(element, value);
  else element.value = value;
}

/**
 * Installs the document-level capture handler. `inScope` decides which fields belong to Settings
 * (the page's main area and the dialogs opened from it). Returns the uninstall function.
 */
export function installSettingsEscapeRevert(
  doc: Document,
  inScope: (field: HTMLInputElement | HTMLTextAreaElement) => boolean,
): () => void {
  const baselines = new WeakMap<Element, string>();
  const onFocusIn = (event: FocusEvent) => {
    if (isRevertableTextField(event.target)) baselines.set(event.target, event.target.value);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.isComposing) return;
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    const field = event.target;
    if (!isRevertableTextField(field) || !inScope(field)) return;
    const baseline = baselines.get(field);
    // Consumed even when nothing changed: Escape in a text field never closes the dialog behind it.
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    const revert = draftActions.get(field);
    if (revert) return revert();
    if (baseline === undefined || baseline === field.value) return;
    setNativeValue(field, baseline);
    const EventCtor = field.ownerDocument.defaultView?.Event ?? Event;
    field.dispatchEvent(new EventCtor("input", { bubbles: true }));
  };
  doc.addEventListener("focusin", onFocusIn, true);
  doc.addEventListener("keydown", onKeyDown, true);
  return () => {
    doc.removeEventListener("focusin", onFocusIn, true);
    doc.removeEventListener("keydown", onKeyDown, true);
  };
}
