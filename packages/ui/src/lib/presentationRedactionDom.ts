// Presentation mode safety net (specs/app-ui-refresh-2026-10.md §1): while the mode is on, the text
// the window shows is checked for email addresses, organization names and the home-folder path, and
// those are hidden, whichever surface drew them. Text nodes only: typed values (inputs, text areas,
// editable regions), scripts and styles are never touched, and nothing stored or sent changes. When
// the mode ends, every changed node gets its original text back.
import { redactIdentityText, type IdentityDetails } from "@/lib/presentationMode.js";

const SKIPPED_TAGS: ReadonlySet<string> = new Set(["SCRIPT", "STYLE", "TEXTAREA", "INPUT", "CODE-EDITOR", "CANVAS"]);

function isSkipped(node: Node): boolean {
  for (let element: Node | null = node.parentNode; element; element = element.parentNode) {
    if (element.nodeType !== 1) continue;
    const el = element as HTMLElement;
    if (SKIPPED_TAGS.has(el.tagName) || el.isContentEditable === true || el.getAttribute?.("contenteditable") === "true") {
      return true;
    }
    // The terminal and the code editor keep their own text; they are inputs, not displayed identity.
    if (el.classList?.contains("xterm") || el.classList?.contains("monaco-editor")) return true;
  }
  return false;
}

/**
 * Starts hiding identity details under `root`. `getDetails` is read on every pass, so a home folder
 * that becomes known later is applied. Returns a function that stops and restores the original text.
 */
export function startPresentationRedaction(root: Node, getDetails: () => IdentityDetails): () => void {
  const doc = root.ownerDocument ?? (root as Document);
  const view = doc.defaultView;
  if (!view) return () => {};
  const changed = new Map<Text, string>();

  const redactNode = (node: Text) => {
    const current = node.nodeValue ?? "";
    if (!current) return;
    const redacted = redactIdentityText(current, getDetails());
    if (redacted === current) return;
    if (isSkipped(node)) return;
    // Remember the first original of this node; a later React update replaces the text and we redact it again.
    if (!changed.has(node)) changed.set(node, current);
    else if (changed.get(node) !== current) changed.set(node, current);
    node.nodeValue = redacted;
  };

  const walk = (start: Node) => {
    if (start.nodeType === 3) {
      redactNode(start as Text);
      return;
    }
    const walker = doc.createTreeWalker(start, 4 /* NodeFilter.SHOW_TEXT */);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) redactNode(node as Text);
  };

  const observer = new view.MutationObserver((records) => {
    for (const record of records) {
      if (record.type === "characterData") redactNode(record.target as Text);
      else for (const added of Array.from(record.addedNodes)) walk(added);
    }
  });
  walk(root);
  observer.observe(root, { subtree: true, childList: true, characterData: true });

  return () => {
    observer.disconnect();
    for (const [node, original] of changed) {
      if (node.isConnected) node.nodeValue = original;
    }
    changed.clear();
  };
}
