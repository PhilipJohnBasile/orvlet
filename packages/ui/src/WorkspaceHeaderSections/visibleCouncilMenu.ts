/** The same window bar must offer a working drawer entry before its toggle can disappear. */
export function visibleCouncilMenu(bar: HTMLElement | null) {
  const trigger = bar?.querySelector<HTMLButtonElement>('[data-window-bar-council-access="true"]');
  // Opening a modal menu temporarily marks its background aria-hidden without changing its layout.
  if (!trigger || trigger.disabled || trigger.closest("[hidden], [inert]")) return null;
  const { width, height } = trigger.getBoundingClientRect();
  return width > 0 && height > 0 ? trigger : null;
}
