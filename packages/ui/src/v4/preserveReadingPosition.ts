// Hold a collapsed text range through reflow, including delayed virtual row measurement.
export function preserveReadingPosition(scroller: HTMLElement, enabled: () => boolean): () => void {
  if (typeof ResizeObserver === "undefined") return () => {};
  const doc = scroller.ownerDocument;
  let width = scroller.clientWidth;
  let anchor: { range: Range; offset: number } | undefined;
  let frame = 0;
  let settleUntil = 0;
  function capture() {
    if (frame || width !== scroller.clientWidth) return;
    anchor = undefined;
    if (!enabled() || !scroller.scrollTop) return;
    const box = scroller.getBoundingClientRect();
    const x = box.left + box.width / 2;
    for (let y = box.top + 8; y < Math.min(box.bottom, box.top + 64); y += 8) {
      const caret = doc.caretPositionFromPoint?.(x, y);
      if (caret && caret.offsetNode?.nodeType !== 3) continue;
      const range = caret ? doc.createRange() : doc.caretRangeFromPoint?.(x, y);
      if (!range) continue;
      if (caret) range.setStart(caret.offsetNode, caret.offset);
      range.collapse(true);
      if (range.startContainer.nodeType !== 3 || !scroller.contains(range.startContainer)) continue;
      const offset = range.getBoundingClientRect().top - box.top;
      if (offset < 0 || offset >= box.height) continue;
      anchor = { range, offset };
      break;
    }
  }
  function restore() {
    if (!anchor || !enabled() || anchor.range.startContainer.nodeType !== 3 || !scroller.contains(anchor.range.startContainer)) return false;
    const delta = anchor.range.getBoundingClientRect().top - scroller.getBoundingClientRect().top - anchor.offset;
    if (Math.abs(delta) > 0.5) scroller.scrollTop += delta;
    return true;
  }
  function settle() {
    frame = 0;
    if (restore() && performance.now() < settleUntil) frame = requestAnimationFrame(settle);
    else capture();
  }
  function interrupt() {
    cancelAnimationFrame(frame);
    frame = 0;
    anchor = undefined;
  }
  function readerInput() {
    // A tap or a wheel at its limit may produce no scroll event. Keep a usable caret in that case.
    interrupt();
    capture();
  }
  const observer = new ResizeObserver(() => {
    if (width === scroller.clientWidth) return capture();
    width = scroller.clientWidth;
    // The timeline settles its virtual content width after 120 ms. Hold the same Range until
    // the resulting measurements have landed, even if intermediate scroll events fire.
    settleUntil = performance.now() + 200;
    cancelAnimationFrame(frame);
    settle();
  });
  observer.observe(scroller);
  capture();
  scroller.addEventListener("scroll", capture);
  const inputs = ["wheel", "touchmove", "keydown", "pointerdown"];
  for (const event of inputs) scroller.addEventListener(event, readerInput, { passive: true });
  return () => {
    observer.disconnect();
    interrupt();
    scroller.removeEventListener("scroll", capture);
    for (const event of inputs) scroller.removeEventListener(event, readerInput);
  };
}
