import { useLayoutEffect, useRef } from "react";
import {
  COMPOSER_COLLAPSE_PRIORITY,
  orderByComposerCollapsePriority,
} from "@/prompt-editor/composerCollapsePriority.js";

/** DOM layout only; permission, plan and other business state stay with their own hooks. */
function fitComposerToolbar(root: HTMLElement) {
  const available = root.querySelector<HTMLElement>("[data-composer-leading-actions]");
  const content = root.querySelector<HTMLElement>("[data-composer-leading-content]");
  if (!available || !content) return;
  const controls = orderByComposerCollapsePriority(
    Array.from(root.querySelectorAll<HTMLElement>("[data-composer-collapse-priority]")),
    (control) => control.dataset.composerCollapsePriority,
  );
  // Measure a fresh single row before deriving compact labels or additional rows.
  delete root.dataset.composerStacked;
  delete root.dataset.composerModelIcon;
  root.style.removeProperty("--composer-model-max-width");
  delete root.dataset.composerProviderCompact;
  for (const control of controls) delete control.dataset.composerCompact;
  const prefixLine = root.querySelector<HTMLElement>(".composer-provider-prefix")?.parentElement;
  if (prefixLine && prefixLine.scrollWidth > prefixLine.clientWidth) {
    root.dataset.composerProviderCompact = "true";
  }
  const fits = () =>
    content.getBoundingClientRect().width <= available.getBoundingClientRect().width;
  for (const control of controls) {
    if (fits()) return;
    control.dataset.composerCompact = "true";
    if (
      control.dataset.composerCollapsePriority ===
        String(COMPOSER_COLLAPSE_PRIORITY.permissionMode) &&
      !fits()
    ) {
      root.dataset.composerProviderCompact = "true";
    }
  }
  const model = root.querySelector<HTMLElement>(".composer-model-trigger");
  if (!fits() && model) {
    if (!root.dataset.composerProviderCompact) {
      root.dataset.composerProviderCompact = "true";
      if (fits()) return;
    }
    const trailing = root.querySelector<HTMLElement>("[data-composer-trailing-actions]");
    const gap = Number.parseFloat(getComputedStyle(root).columnGap) || 12;
    const overflow = Math.max(
      content.getBoundingClientRect().width - available.getBoundingClientRect().width,
      trailing
        ? content.getBoundingClientRect().width +
            trailing.getBoundingClientRect().width +
            gap -
            root.getBoundingClientRect().width
        : 0,
    );
    const fullModelWidth = Math.max(model.getBoundingClientRect().width, model.scrollWidth + 4);
    let modelWidth = Math.max(28, Math.floor(fullModelWidth - overflow));
    if (modelWidth < 80) root.dataset.composerModelIcon = "true";
    else {
      root.style.setProperty("--composer-model-max-width", `${modelWidth}px`);
      // The estimate can over-shrink (other trailing controls reflow once the label narrows):
      // give the model any row space that is still free, so it is not truncated beside a gap.
      const free = Math.min(
        available.getBoundingClientRect().width - content.getBoundingClientRect().width,
        trailing
          ? root.getBoundingClientRect().width -
              content.getBoundingClientRect().width -
              trailing.getBoundingClientRect().width -
              gap
          : Number.POSITIVE_INFINITY,
      );
      if (free >= 1) {
        modelWidth = Math.min(fullModelWidth, modelWidth + Math.floor(free));
        root.style.setProperty("--composer-model-max-width", `${modelWidth}px`);
      }
    }
  }
  // Fixed controls, larger text or optional actions can exceed even the icon-only row.
  // Give both groups their own rows instead of letting the trailing group cover the leading one.
  if (!fits()) {
    root.dataset.composerStacked = "true";
    delete root.dataset.composerModelIcon;
    root.style.setProperty("--composer-model-max-width", "min(20rem, 100%)");
    for (const control of controls) delete control.dataset.composerCompact;
    // The probe measures the full leading row before allowing the live row to wrap.
    content.style.maxWidth = "none";
    content.style.flexWrap = "nowrap";
    for (const control of controls) {
      if (fits()) break;
      control.dataset.composerCompact = "true";
    }
    content.style.removeProperty("max-width");
    content.style.removeProperty("flex-wrap");
  }
}

export function useComposerToolbarFit() {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    const update = () => {
      if (!root.parentElement || root.getBoundingClientRect().width <= 0) return;
      // Try to start on an invisible copy, to avoid moving back, losing when the real button is measured hover or closed Tooltip.
      const probe = root.cloneNode(true) as HTMLElement;
      probe.setAttribute("aria-hidden", "true");
      probe.inert = true;
      Object.assign(probe.style, {
        position: "absolute",
        visibility: "hidden",
        pointerEvents: "none",
        width: `${root.getBoundingClientRect().width}px`,
        left: "0",
        top: "0",
      });
      root.parentElement.append(probe);
      try {
        fitComposerToolbar(probe);
        for (const key of ["composerModelIcon", "composerProviderCompact", "composerStacked"]) {
          if (probe.dataset[key]) root.dataset[key] = probe.dataset[key];
          else delete root.dataset[key];
        }
        const modelMaxWidth = probe.style.getPropertyValue("--composer-model-max-width");
        if (modelMaxWidth) root.style.setProperty("--composer-model-max-width", modelMaxWidth);
        else root.style.removeProperty("--composer-model-max-width");
        const live = root.querySelectorAll<HTMLElement>("[data-composer-collapse-priority]");
        const measured = probe.querySelectorAll<HTMLElement>("[data-composer-collapse-priority]");
        live.forEach((control, index) => {
          if (measured[index]?.dataset.composerCompact) control.dataset.composerCompact = "true";
          else delete control.dataset.composerCompact;
        });
      } finally {
        probe.remove();
      }
    };
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    const observe = () => {
      resize?.disconnect();
      resize?.observe(root);
      for (const element of root.querySelectorAll<HTMLElement>(
        "[data-composer-leading-actions], [data-composer-leading-content], [data-composer-trailing-actions]",
      ))
        resize?.observe(element);
      update();
    };
    // Not observing the layout properties themselves, prevent writing data-composer-compact Caused the transfer to measurement.
    const mutations = new MutationObserver(observe);
    mutations.observe(root, { childList: true, subtree: true, characterData: true });
    observe();
    return () => {
      resize?.disconnect();
      mutations.disconnect();
    };
  }, []);
  return ref;
}
