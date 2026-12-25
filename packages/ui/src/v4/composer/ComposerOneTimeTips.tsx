// One-time tips of the new layout (specs/ui-redesign.md, row P1-4): shown once on the first `/` or `@` typed in the composer
// and on the first tool request; dismissible, never returns.
import { useEffect, useSyncExternalStore } from "react";
import { XIcon } from "lucide-react";
import { TIP_TEXT, claimTip, type TipId } from "@/v4/composer/starterPrompts.js";

// The visible tip lives outside the component: a tip is claimed once, so a remount of the shell (opening a task) must not lose it.
let activeTip: TipId | null = null;
const tipListeners = new Set<() => void>();
function setActiveTip(next: TipId | null): void {
  activeTip = next;
  for (const listener of tipListeners) listener();
}
function subscribeTip(listener: () => void): () => void {
  tipListeners.add(listener);
  return () => tipListeners.delete(listener);
}

export function ComposerOneTimeTips() {
  const tip = useSyncExternalStore(subscribeTip, () => activeTip, () => null);
  const setTip = setActiveTip;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target?.closest?.('[data-testid="v4-composer-input"]')) return;
      const id: TipId | null = event.key === "/" ? "slash" : event.key === "@" ? "mention" : null;
      if (id && claimTip(id)) setTip(id);
    };
    window.addEventListener("keydown", onKey, true);
    const checkToolRequest = () => {
      if (document.querySelector('[data-testid="permission-panel"]') && claimTip("tool")) setTip("tool");
    };
    // The panel can already be on screen when this mounts (inside the permission panel itself), so check once now.
    checkToolRequest();
    const observer = new MutationObserver(checkToolRequest);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => {
      window.removeEventListener("keydown", onKey, true);
      observer.disconnect();
    };
  }, []);

  if (!tip) return null;
  return (
    <div className="flex items-center gap-2 rounded-lg border border-border px-3 py-1.5 text-ui-sm text-foreground-subtle" role="status" data-testid="composer-tip" data-tip={tip}>
      <span className="min-w-0 flex-1">{TIP_TEXT[tip]}</span>
      <button type="button" aria-label="Dismiss tip" className="shrink-0" onClick={() => setTip(null)} data-testid="composer-tip-dismiss">
        <XIcon className="size-3.5" />
      </button>
    </div>
  );
}
