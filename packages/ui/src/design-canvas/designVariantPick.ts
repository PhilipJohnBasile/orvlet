// Pick a part by clicking inside a variant frame (specs/design-mode.md, row 2892d). The guest script only highlights elements with an id on
// hover and reports the clicked id through the console-message channel; the host sets the part select. It never writes anywhere.
const PICK_PREFIX = "__orvlet_variant_pick:";

export const DESIGN_VARIANT_PICK_SCRIPT = `(() => {
  if (window.__orvletVariantPick) return;
  const report = (payload) => console.log(${JSON.stringify(PICK_PREFIX)} + JSON.stringify(payload));
  const withId = (node) => (node && node.closest ? node.closest("[id]") : null);
  const over = (event) => { const el = withId(event.target); if (el) el.style.outline = "2px dashed #2563eb"; };
  const out = (event) => { const el = withId(event.target); if (el) el.style.outline = ""; };
  const click = (event) => { const el = withId(event.target); if (!el) return; event.preventDefault(); event.stopPropagation(); el.style.outline = ""; report({ id: el.id }); };
  document.addEventListener("mouseover", over);
  document.addEventListener("mouseout", out);
  document.addEventListener("click", click, true);
  window.__orvletVariantPick = { off() { document.removeEventListener("mouseover", over); document.removeEventListener("mouseout", out); document.removeEventListener("click", click, true); delete window.__orvletVariantPick; } };
})()`;

export const DESIGN_VARIANT_PICK_OFF_SCRIPT = "(() => { if (window.__orvletVariantPick) window.__orvletVariantPick.off(); })()";

export function parseDesignVariantPick(message: string): string | null {
  if (!message.startsWith(PICK_PREFIX)) return null;
  try {
    const value = JSON.parse(message.slice(PICK_PREFIX.length)) as { id?: unknown };
    if (typeof value.id === "string" && value.id.length > 0 && value.id.length <= 256) return value.id;
  } catch {
    // Not one of ours.
  }
  return null;
}
