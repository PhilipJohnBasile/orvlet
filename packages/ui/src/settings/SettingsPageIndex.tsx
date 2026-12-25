// "On this page" index of a long Settings page (specs/settings-structure.md, "Settings sidebar and
// resource pages"). It lists the page's own group headings (the h3 of each SettingsSubsection),
// follows the scroll position and jumps to a heading. It only reads the rendered page; it never
// changes a setting.
import { useCallback, useEffect, useState, type RefObject } from "react";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { cn } from "@/components/lib/utils.js";

export const TID_SETTINGS_PAGE_INDEX = "settings-page-index";

/** Pages with fewer headings than this are short enough to read without an index. */
const MIN_INDEX_ENTRIES = 3;
/** A heading counts as the current one once it is this close to the top of the scroll area. */
const ACTIVE_OFFSET_PX = 96;

export interface SettingsPageIndexEntry {
  key: string;
  label: string;
  element: HTMLElement;
}

/** Marks a part of a heading (such as an item count) that the index leaves out of its label. */
export const SETTINGS_PAGE_INDEX_IGNORE_ATTRIBUTE = "data-settings-page-index-ignore";

/** The heading's text without the parts marked with SETTINGS_PAGE_INDEX_IGNORE_ATTRIBUTE. */
export function headingLabel(element: HTMLElement): string {
  const clone = element.cloneNode(true) as HTMLElement;
  for (const ignored of clone.querySelectorAll(`[${SETTINGS_PAGE_INDEX_IGNORE_ATTRIBUTE}]`)) {
    ignored.remove();
  }
  return (clone.textContent ?? "").replace(/\s+/gu, " ").trim();
}

function collectEntries(container: HTMLElement): SettingsPageIndexEntry[] {
  const collected: { label: string; element: HTMLElement }[] = [];
  for (const element of container.querySelectorAll<HTMLElement>("h2, h3")) {
    // Headings inside cards, settings group cards, dialogs, lists and status hint blocks name items, not parts of the page.
    if (
      element.closest(
        '[data-slot="card"], [data-slot="settings-group"], [role="dialog"], li, [data-settings-page-index], [data-settings-page-index-skip]',
      )
    ) {
      continue;
    }
    if (element.getClientRects().length === 0) continue;
    const explicitLabel = element.dataset.settingsPageIndexLabel?.trim();
    // Screen-reader-only headings are not rail entries unless given an explicit page-index label
    // (for example the leading "Network & offline" section on Privacy & data).
    if (element.classList.contains("sr-only") && !explicitLabel) continue;
    const label = explicitLabel || headingLabel(element);
    if (!label) continue;
    collected.push({ label, element: explicitLabel ? (element.closest("section") ?? element) : element });
  }
  // Pages render section headings with stable ids; when they exist the rail lists sections
  // only, not every subsection heading inside them (specs/feature-discoverability.md).
  const sectionLevel = collected.filter(
    (entry) =>
      entry.element.id.startsWith("settings-page-section-") ||
      entry.element.hasAttribute("data-settings-page-section"),
  );
  const deduped: { label: string; element: HTMLElement }[] = [];
  const seen = new Set<string>();
  // Keep the LAST heading per label: pages like Advanced repeat a section name in a top
  // navigation list before the section itself; the section is the useful jump target.
  // Use section-level headings only when the page itself has enough sections to populate the index;
  // single-section or two-section long pages (like General) fall back to their top-level subsection headings.
  const sourceEntries = sectionLevel.length >= MIN_INDEX_ENTRIES ? sectionLevel : collected;
  for (const entry of [...sourceEntries].reverse()) {
    if (seen.has(entry.label)) continue;
    seen.add(entry.label);
    deduped.unshift(entry);
  }
  return deduped.map((entry, index) => ({ key: `${index}:${entry.label}`, label: entry.label, element: entry.element }));
}

function sameEntries(a: SettingsPageIndexEntry[], b: SettingsPageIndexEntry[]): boolean {
  return (
    a.length === b.length &&
    a.every((entry, index) => entry.key === b[index]?.key && entry.element === b[index]?.element)
  );
}

/**
 * Tracks the headings rendered inside `contentRef` and which one is current in `scrollRef`.
 * `resetKey` (the active section) restarts the observation when the page changes.
 */
export function useSettingsPageIndex(
  contentRef: RefObject<HTMLElement | null>,
  scrollRef: RefObject<HTMLElement | null>,
  resetKey: string,
) {
  const [entries, setEntries] = useState<SettingsPageIndexEntry[]>([]);
  const [activeKey, setActiveKey] = useState<string | null>(null);

  useEffect(() => {
    const container = contentRef.current;
    if (!container) return;
    let frame = 0;
    const collect = () => {
      frame = 0;
      const next = collectEntries(container);
      setEntries((previous) => (sameEntries(previous, next) ? previous : next));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(collect);
    };
    collect();
    // Sections load their data asynchronously and switch sub-tabs; re-read headings after each
    // structural change, at most once per frame.
    const observer = new MutationObserver(schedule);
    observer.observe(container, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [contentRef, resetKey]);

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || entries.length < MIN_INDEX_ENTRIES) {
      setActiveKey(null);
      return;
    }
    let frame = 0;
    const update = () => {
      frame = 0;
      const scrollerTop = scroller.getBoundingClientRect().top;
      const top = scrollerTop + ACTIVE_OFFSET_PX;
      let current: string | null = null;
      for (const entry of entries) {
        if (entry.element.getBoundingClientRect().top <= top) current = entry.key;
        else break;
      }
      // Highlight the first indexed heading when it sits directly under the page header,
      // but never highlight a heading that is still far down or off-screen below the fold.
      if (
        current === null &&
        entries[0] &&
        entries[0].element.getBoundingClientRect().top <= scrollerTop + 180
      ) {
        current = entries[0].key;
      }
      // At the very end of a scrolled page the last heading may never reach the top; avoid falsely
      // marking the last heading active when the page hasn't scrolled at all.
      if (
        scroller.scrollTop > 0 &&
        scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2
      ) {
        current = entries[entries.length - 1]?.key ?? current;
      }
      setActiveKey(current);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    scroller.addEventListener("scroll", schedule, { passive: true });
    return () => {
      scroller.removeEventListener("scroll", schedule);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [entries, scrollRef]);

  const jumpTo = useCallback(
    (key: string) => {
      const scroller = scrollRef.current;
      const entry = entries.find((candidate) => candidate.key === key);
      if (!scroller || !entry || !entry.element.isConnected) return;
      const reduceMotion =
        typeof window !== "undefined" &&
        window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      const heading = entry.element.matches("h2, h3")
        ? entry.element
        : (entry.element.querySelector<HTMLElement>("h2, h3") ?? entry.element);
      const offset =
        heading.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 14;
      scroller.scrollTo({
        top: scroller.scrollTop + offset,
        behavior: reduceMotion ? "auto" : "smooth",
      });
      setActiveKey(key);
    },
    [entries, scrollRef],
  );

  const visibleEntries = entries.length >= MIN_INDEX_ENTRIES ? entries : [];
  return { entries: visibleEntries, activeKey, jumpTo };
}

interface SettingsPageIndexProps {
  entries: SettingsPageIndexEntry[];
  activeKey: string | null;
  onJump: (key: string) => void;
}

/**
 * The index as indented anchors under the active page's row in the Settings navigation column (DESIGN.md "Shell and
 * pages": at most one sub-navigation column, no per-page right rail). The row stays a quiet text link; the current
 * heading is foreground and medium weight, never a bar.
 */
export function SettingsPageAnchors({ entries, activeKey, onJump }: SettingsPageIndexProps) {
  const { intl } = useOrvletIntl();
  if (entries.length === 0) return null;
  const label = intl.formatMessage({ id: "settings.pageIndex.label" });
  return (
    <nav aria-label={label} data-testid={TID_SETTINGS_PAGE_INDEX} data-settings-page-index="" className="pb-1">
      <ul className="space-y-1">
        {entries.map((entry) => {
          const active = entry.key === activeKey;
          return (
            <li key={entry.key}>
              <button
                type="button"
                aria-current={active ? "location" : undefined}
                onClick={() => onJump(entry.key)}
                title={entry.label}
                className={cn(
                  "block w-full whitespace-normal break-words rounded-md py-1 pl-8 pr-2 text-left text-ui-sm leading-snug transition-colors hover:text-foreground",
                  active ? "font-medium text-foreground" : "text-foreground-subtle",
                )}
              >
                {entry.label}
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
