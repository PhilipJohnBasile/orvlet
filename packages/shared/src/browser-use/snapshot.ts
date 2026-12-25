import { z } from "zod";

/** Self-contained page helpers shared by embedded and managed snapshots; never serialize a bundled function. */
export const BROWSER_SNAPSHOT_PRIVACY_SCRIPT = String.raw`
function isSensitiveSnapshotField(element) {
  var tag = String(element.tagName || '').toLowerCase();
  if (tag !== 'input' && tag !== 'textarea' && tag !== 'select') return false;
  if (String(element.getAttribute('type') || '').toLowerCase() === 'password') return true;
  return String(element.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/).some(function(token) {
    return token === 'current-password' || token === 'new-password' || token === 'one-time-code' || token.indexOf('cc-') === 0;
  });
}
function snapshotFieldValue(element) {
  var value = element.value == null ? '' : String(element.value);
  return value && isSensitiveSnapshotContent(element) ? '[REDACTED]' : value;
}
function isSensitiveSnapshotContent(element) {
  for (var current = element; current; current = current.parentElement) {
    if (isSensitiveSnapshotField(current)) return true;
  }
  return false;
}
function snapshotReadableText(element) {
  if (isSensitiveSnapshotContent(element)) return '';
  var text = element.innerText || element.textContent || '';
  var fields = element.querySelectorAll('input,textarea,select');
  for (var i = 0; i < fields.length; i++) {
    if (!isSensitiveSnapshotField(fields[i])) continue;
    var content = fields[i].textContent;
    if (content) text = text.split(content).join('[REDACTED]');
  }
  return text;
}
`;

export const browserElementRectSchema = z
  .object({
    x: z.number(),
    y: z.number(),
    width: z.number(),
    height: z.number(),
  })
  .strict();
export type BrowserElementRect = z.infer<typeof browserElementRectSchema>;

/**
 * Only individual interactive elements are listed immediately, providing role, name, and ref location information to avoid transferring the entire page DOM.
 * refs are assigned in stable DOM order (e1, e2, ...); subsequent actions use ref and position.
 */
export const browserSnapshotElementSchema = z
  .object({
    ref: z.string().min(1),
    tag: z.string(),
    role: z.string().optional(),
    /** accessibleName */
    name: z.string().optional(),
    text: z.string().optional(),
    value: z.string().optional(),
    disabled: z.boolean().optional(),
    checked: z.boolean().optional(),
    selector: z.string(),
    xpath: z.string(),
    rect: browserElementRectSchema,
    inViewport: z.boolean(),
    /** The parent's interactable element ref (level tracking; top-level/unfathomable elements can be ignored during interaction). */
    parentRef: z.string().optional(),
    /** The element's source frame path (some source) when the iframe is registered, e.g. "0>2"; the main document is ignored. */
    framePath: z.string().optional(),
    /** It has stable characteristics and is used to build locators from DOM facts; it does not return high-noise fields like class/style/src. */
    attributes: z.record(z.string(), z.string()).optional(),
  })
  .strict();
export type BrowserSnapshotElement = z.infer<typeof browserSnapshotElementSchema>;

/**
 * A visible text DOM node. It is read-only on the page; movement and handling are still maintained separately via elements/ref,
 * avoiding spending the action ref budget on text nodes. ref exists only when the text is an element.
 */
export const browserSnapshotDomNodeSchema = z
  .object({
    tag: z.string(),
    depth: z.number().int().nonnegative(),
    inViewport: z.boolean(),
    ref: z.string().min(1).optional(),
    role: z.string().optional(),
    name: z.string().optional(),
    text: z.string().optional(),
    attributes: z.record(z.string(), z.string()).optional(),
  })
  .strict();
export type BrowserSnapshotDomNode = z.infer<typeof browserSnapshotDomNodeSchema>;

export const browserSnapshotSchema = z
  .object({
    url: z.string(),
    title: z.string(),
    /**
     * A visible text DOM node; the optional fields keep compatibility with the old backend/result protocol.
     * It must be defined before elements: Zod rebuilds the object in schema order, so when a large page tool result is truncated
     * the model should see the page text first, not the text selector/xpath/rect action details.
     */
    dom: z.array(browserSnapshotDomNodeSchema).optional(),
    /** True if the text DOM node exceeds the internal budget. */
    domTruncated: z.boolean().optional(),
    elements: z.array(browserSnapshotElementSchema),
    /** Number of elements truncated when maxElements is reached. */
    truncated: z.boolean(),
  })
  .strict();
export type BrowserSnapshot = z.infer<typeof browserSnapshotSchema>;
