/** Keep inline approval controls above the sticky composer without moving keyboard focus. */
export function installInlineApprovalClearance(viewport: HTMLElement, dock: HTMLElement): () => void {
  const view = viewport.ownerDocument.defaultView;
  if (!view) return () => {};
  const previous = viewport.style.scrollPaddingBottom;
  let frame: number | undefined;

  let observedPanel: Element | null = null;
  const revealFocused = () => {
    frame = undefined;
    const control = viewport.ownerDocument.activeElement;
    const panel = control && viewport.contains(control) && !dock.contains(control)
      ? control.closest('[data-testid="permission-panel"]') : null;
    if (panel !== observedPanel) {
      if (observedPanel) observer?.unobserve(observedPanel);
      observedPanel = panel;
      if (panel) observer?.observe(panel);
    }
    if (!control || !panel) return;
    const confirm = panel?.querySelector<HTMLElement>("[data-permission-confirm]");
    if (!confirm) return;

    const top = viewport.getBoundingClientRect().top;
    const bottom = dock.getBoundingClientRect().top;
    const focus = control.getBoundingClientRect();
    const action = confirm.getBoundingClientRect();
    if (action.bottom > bottom && action.top >= focus.top && action.bottom - focus.top <= bottom - top) {
      confirm.scrollIntoView({ block: "nearest", inline: "nearest" });
    } else if (focus.top < top || focus.bottom > bottom) {
      control.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  };
  const schedule = () => {
    if (frame === undefined) frame = view.requestAnimationFrame(revealFocused);
  };
  const measure = () => {
    viewport.style.scrollPaddingBottom = Math.min(dock.offsetHeight, Math.max(0, viewport.clientHeight - 48)) + "px";
    schedule();
  };

  const observer = view.ResizeObserver ? new view.ResizeObserver(measure) : undefined;
  measure();
  observer?.observe(dock);
  observer?.observe(viewport);
  if (!observer) view.addEventListener("resize", measure);
  const onClick = (event: MouseEvent) => {
    if ((event.target as Element | null)?.closest?.('[data-testid="permission-panel"]')) schedule();
  };
  viewport.addEventListener("click", onClick);
  viewport.addEventListener("focusin", schedule);
  return () => {
    observer?.disconnect();
    view.removeEventListener("resize", measure);
    viewport.removeEventListener("click", onClick);
    viewport.removeEventListener("focusin", schedule);
    if (frame !== undefined) view.cancelAnimationFrame(frame);
    viewport.style.scrollPaddingBottom = previous;
  };
}
