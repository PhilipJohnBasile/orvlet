/**
 * `extractData` browser command (row 1811, specs/browser-pane-refresh-2026-10.md): structured data
 * from the page through a read-only JavaScript sandbox.
 *
 * 1. A fixed read-only page script copies the page's content into plain data: title, language, meta
 *    tags, headings, links, images, tables, JSON-LD blocks, the visible text, and the matches of
 *    the caller's named CSS selectors (tag, text, attributes).
 * 2. The caller's expression runs in a separate, empty `node:vm` context in Main that holds only a
 *    deep copy of that data as the global `data`. It has no `document`, `window`, network, timers or
 *    Node objects, cannot create code from strings, runs synchronously with a time limit, and can
 *    return only JSON. It cannot reach the page, so it cannot change it.
 */
import { createContext, runInContext } from "node:vm";
import type { BrowserCommand, BrowserCommandResult } from "@orvlet/shared";
import type { BrowserCommandDone } from "./browserCommandResult.js";
import { executionError } from "./browserCommandResult.js";
import type { ControlledView } from "./browserCommandTypes.js";

export const EXTRACT_SNAPSHOT_MAX_CHARS = 1_500_000;
export const EXTRACT_RESULT_MAX_CHARS = 1_000_000;
export const EXTRACT_TIME_LIMIT_MS = 2_000;

/** The read-only script; `selectors` maps names to CSS selectors. */
export function extractSnapshotScript(selectors: Record<string, string>): string {
  return `(() => {
  const clip = (value, max) => String(value == null ? '' : value).replace(/\\s+/g, ' ').trim().slice(0, max);
  const query = (selector) => { try { return Array.from(document.querySelectorAll(selector)); } catch (error) { return null; } };
  const data = { url: location.href, title: document.title, lang: document.documentElement.lang || '', meta: {}, headings: [], links: [], images: [], tables: [], jsonLd: [], selections: {}, text: '' };
  for (const node of Array.from(document.querySelectorAll('meta[name], meta[property]')).slice(0, 200)) {
    const key = node.getAttribute('name') || node.getAttribute('property');
    if (key && !(key in data.meta)) data.meta[key] = clip(node.getAttribute('content'), 500);
  }
  for (const node of Array.from(document.querySelectorAll('h1, h2, h3, h4, h5, h6')).slice(0, 300)) data.headings.push({ level: Number(node.tagName.slice(1)), text: clip(node.textContent, 300) });
  for (const node of Array.from(document.links).slice(0, 800)) data.links.push({ text: clip(node.textContent, 200), href: node.href });
  for (const node of Array.from(document.images).slice(0, 400)) data.images.push({ src: node.currentSrc || node.src, alt: clip(node.alt, 200), width: node.naturalWidth || 0, height: node.naturalHeight || 0 });
  for (const table of Array.from(document.querySelectorAll('table')).slice(0, 20)) {
    const rows = Array.from(table.rows).slice(0, 200).map((row) => Array.from(row.cells).slice(0, 40).map((cell) => clip(cell.textContent, 300)));
    const caption = table.caption ? clip(table.caption.textContent, 200) : '';
    data.tables.push({ caption, rows });
  }
  for (const node of Array.from(document.querySelectorAll('script[type="application/ld+json"]')).slice(0, 20)) {
    const raw = node.textContent || '';
    if (raw.length > 200000) continue;
    try { data.jsonLd.push(JSON.parse(raw)); } catch (error) { /* not JSON: skipped */ }
  }
  const selections = ${JSON.stringify(selectors)};
  for (const name of Object.keys(selections)) {
    const matches = query(selections[name]);
    data.selections[name] = matches === null ? { error: 'invalid selector' } : matches.slice(0, 300).map((node) => {
      const attrs = {};
      for (const attr of Array.from(node.attributes).slice(0, 30)) attrs[attr.name] = clip(attr.value, 500);
      return { tag: node.tagName.toLowerCase(), text: clip(node.textContent, 1000), attrs };
    });
  }
  data.text = clip(document.body ? (document.body.innerText || document.body.textContent) : '', 200000);
  return JSON.stringify(data);
})()`;
}

export type SandboxResult = { ok: true; value: unknown } | { ok: false; message: string };

/**
 * Runs `expression` against `snapshotJson` in an empty context. The expression is either a value
 * expression that uses `data`, or a function expression that receives `data`.
 */
export function evaluateInSandbox(snapshotJson: string, expression: string): SandboxResult {
  const context = createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
  try {
    // The copy is parsed inside the context, so the code never holds an object of the host realm.
    (context as Record<string, unknown>).__snapshot = snapshotJson;
    runInContext(
      `(() => {
        const freeze = (value) => { if (value && typeof value === 'object') { for (const key of Object.keys(value)) freeze(value[key]); Object.freeze(value); } return value; };
        globalThis.data = freeze(JSON.parse(__snapshot));
        delete globalThis.__snapshot;
        delete globalThis.console;
      })()`,
      context,
      { timeout: EXTRACT_TIME_LIMIT_MS },
    );
    const output = runInContext(
      `(() => {
        let value = (${expression}\n);
        if (typeof value === 'function') value = value(globalThis.data);
        if (value !== null && typeof value === 'object' && typeof value.then === 'function') {
          // A rejected promise (a blocked dynamic import) must not surface as an unhandled rejection in Main.
          try { Promise.prototype.then.call(value, undefined, function () {}); } catch (error) { /* not a native promise */ }
          throw new Error('extractData runs synchronously: do not return a Promise');
        }
        const json = JSON.stringify(value === undefined ? null : value);
        if (typeof json !== 'string') throw new Error('The result cannot be serialized as JSON');
        return json;
      })()`,
      context,
      { timeout: EXTRACT_TIME_LIMIT_MS },
    ) as string;
    if (typeof output !== "string" || output.length > EXTRACT_RESULT_MAX_CHARS) {
      return { ok: false, message: `The result is larger than ${EXTRACT_RESULT_MAX_CHARS} characters.` };
    }
    return { ok: true, value: JSON.parse(output) as unknown };
  } catch (error) {
    // A value thrown inside the context is read only as text.
    const message = typeof error === "object" && error !== null && "message" in error ? String((error as { message: unknown }).message) : String(error);
    return { ok: false, message: message.slice(0, 500) };
  }
}

export async function handleExtractData(
  view: ControlledView,
  command: Extract<BrowserCommand, { method: "extractData" }>,
  done: BrowserCommandDone,
): Promise<BrowserCommandResult> {
  const raw = await view.webContents.executeJavaScript(extractSnapshotScript(command.selectors ?? {}));
  if (typeof raw !== "string" || raw.length > EXTRACT_SNAPSHOT_MAX_CHARS) {
    return done(executionError("extractData could not read the page"));
  }
  const result = evaluateInSandbox(raw, command.expression);
  return result.ok ? done({ ok: true, value: result.value }) : done(executionError(`extractData: ${result.message}`));
}
