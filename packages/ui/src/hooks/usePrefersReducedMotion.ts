import { useEffect, useState } from "react";

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

/**
 * True when motion should be reduced: the system setting, or Settings → Appearance → Reduce motion,
 * which sets `data-reduce-motion="reduce"` on the root element (DESIGN.md, "Appearance preferences").
 * The CSS rule for that attribute cannot stop JavaScript-driven animation, so animated components
 * read this instead of the media query alone.
 */
export function readPrefersReducedMotion(): boolean {
  if (typeof document !== "undefined") {
    if (document.documentElement.getAttribute("data-reduce-motion") === "reduce") return true;
  }
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia(REDUCED_MOTION_QUERY).matches;
}

/**
 * The `behavior` for script-driven scrolling (`scrollIntoView`, `scrollTo`): "auto" (an instant jump) when motion is
 * reduced by either signal, otherwise "smooth". Read at call time so a changed preference applies to the next scroll.
 */
export function scrollBehavior(): ScrollBehavior {
  return readPrefersReducedMotion() ? "auto" : "smooth";
}

export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(readPrefersReducedMotion);
  useEffect(() => {
    const update = () => setReduced(readPrefersReducedMotion());
    update();
    const query =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia(REDUCED_MOTION_QUERY)
        : null;
    query?.addEventListener?.("change", update);
    const observer =
      typeof MutationObserver === "undefined" || typeof document === "undefined"
        ? null
        : new MutationObserver(update);
    observer?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-reduce-motion"],
    });
    return () => {
      query?.removeEventListener?.("change", update);
      observer?.disconnect();
    };
  }, []);
  return reduced;
}
