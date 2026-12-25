/**
 * Synchronize the default title that is auto-filled on the page in the same way.
 *
 * The default title was only read from the locale when the form was initialized; other documents are updated after changing language, but the entry box keeps the old language.
 * User entries, template drafts and stored task titles are business data and must not be overwritten by switching the interface language.
 */
export function resolveLocalizedAutomationCreateTitle({
  currentTitle,
  hasInitialDraft,
  isEditing,
  nextDefaultTitle,
  previousDefaultTitle,
  titleTouched,
}: {
  currentTitle: string;
  hasInitialDraft: boolean;
  isEditing: boolean;
  nextDefaultTitle: string;
  previousDefaultTitle: string;
  titleTouched: boolean;
}): string {
  if (isEditing || hasInitialDraft || titleTouched || currentTitle !== previousDefaultTitle) {
    return currentTitle;
  }
  return nextDefaultTitle;
}
