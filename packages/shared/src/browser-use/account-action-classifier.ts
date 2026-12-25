/**
 * Which browser commands could be account steps, and the page script that tells (specs/
 * browser-account-actions-v153-row-1374.md, "Classification"). One copy for every backend: Main's
 * in-app browser and "Your Chrome", and the CLI's headless browser. The script reads tag names,
 * attributes, the associated form and label text only: never a field's value, cookies, stored
 * passwords or request bodies. Labels come from the page and are untrusted; they are shown, never
 * trusted for a decision. Page scripts use no backticks or `${}` (the convention of the desktop's
 * browserCommandScripts.ts). Pure: no I/O.
 */
import type { BrowserCommand } from "./commands.js";

/** How a command's target is found and what it does to it. */
export type AccountActionTargetSpec =
  | { by: "ref"; ref: string; action: AccountActionKindOfStep }
  | { by: "point"; x: number; y: number; action: AccountActionKindOfStep }
  | { by: "focus"; action: AccountActionKindOfStep }
  | { by: "document"; action: "script" }
  | { by: "locator"; selector: string; action: AccountActionKindOfStep };

/** text: enters text; submit: Enter; pointer: clicks or changes a control; drop: drops onto it. */
export type AccountActionKindOfStep = "text" | "submit" | "edit-key" | "pointer" | "drop" | "script";

/** What the page script returns (no values). */
export interface AccountActionFacts {
  sensitive: boolean;
  kind?: string;
  target?: string;
  step?: string;
  fingerprint?: string;
  url?: string;
  origin?: string;
  documentId?: string;
  /** The target could not be found (a stale ref, nothing at the point). */
  unresolved?: boolean;
}

const SUBMIT_KEYS = new Set(["enter", "return", "numpadenter"]);
/** Keys that only move focus or scroll; everything else edits the focused field. */
const NON_EDITING_KEYS = new Set([
  "tab",
  "escape",
  "esc",
  "arrowup",
  "arrowdown",
  "arrowleft",
  "arrowright",
  "up",
  "down",
  "left",
  "right",
  "home",
  "end",
  "pageup",
  "pagedown",
  "shift",
  "control",
  "ctrl",
  "alt",
  "option",
  "meta",
  "cmd",
  "command",
  "capslock",
  "f1",
  "f2",
  "f3",
  "f4",
  "f5",
  "f6",
  "f7",
  "f8",
  "f9",
  "f10",
  "f11",
  "f12",
]);

/** Enter submits; navigation keys do nothing to a field; other keys (characters, Backspace) edit it. */
export function keyStepOf(keys: readonly string[]): AccountActionKindOfStep | undefined {
  const parts = keys.flatMap((key) => key.split("+")).map((part) => part.trim().toLowerCase()).filter(Boolean);
  if (parts.some((part) => SUBMIT_KEYS.has(part))) return "submit";
  if (parts.length > 0 && parts.every((part) => NON_EDITING_KEYS.has(part))) return undefined;
  return "edit-key";
}

/** The target spec of a command that could change a page, or undefined when it cannot. */
export function accountActionTargetSpec(command: BrowserCommand): AccountActionTargetSpec | undefined {
  switch (command.method) {
    case "click":
      if (command.ref) return { by: "ref", ref: command.ref, action: "pointer" };
      if (typeof command.x === "number" && typeof command.y === "number")
        return { by: "point", x: command.x, y: command.y, action: "pointer" };
      return undefined;
    case "type":
      return command.ref ? { by: "ref", ref: command.ref, action: "text" } : { by: "focus", action: "text" };
    case "fill":
      return { by: "ref", ref: command.ref, action: "text" };
    case "press": {
      const action = keyStepOf([command.key]);
      if (!action) return undefined;
      return command.ref ? { by: "ref", ref: command.ref, action } : { by: "focus", action };
    }
    case "cuaKeypress": {
      const action = keyStepOf(command.keys);
      return action ? { by: "focus", action } : undefined;
    }
    case "select":
    case "check":
      return { by: "ref", ref: command.ref, action: "pointer" };
    case "drag":
      if (command.toRef) return { by: "ref", ref: command.toRef, action: "drop" };
      if (command.to) return { by: "point", x: command.to.x, y: command.to.y, action: "drop" };
      return undefined;
    case "cuaDrag": {
      const last = command.path.at(-1);
      return last ? { by: "point", x: last.x, y: last.y, action: "drop" } : undefined;
    }
    case "evaluate":
      return { by: "document", action: "script" };
    case "playwright": {
      const action = command.action;
      if (action.name === "evaluate") return { by: "document", action: "script" };
      if (action.name !== "locator") return undefined;
      switch (action.operation) {
        case "click":
        case "dblclick":
        case "setChecked":
        case "selectOption":
          return { by: "locator", selector: action.selector, action: "pointer" };
        case "fill":
          return { by: "locator", selector: action.selector, action: "text" };
        case "press": {
          const step = keyStepOf([typeof action.value === "string" ? action.value : ""]);
          return step ? { by: "locator", selector: action.selector, action: step } : undefined;
        }
        case "evaluate":
          return { by: "document", action: "script" };
        default:
          return undefined;
      }
    }
    default:
      return undefined;
  }
}

/**
 * The classifier as a function source `function(el, spec)`: `el` is the target (null when there is
 * none), `spec.action` what the step does. Returns AccountActionFacts.
 */
export const ACCOUNT_ACTION_CLASSIFIER_SOURCE = [
  "function(el,spec){",
  "var SENSITIVE_AC={'current-password':'password-field','new-password':'password-field','one-time-code':'verification-code-field','cc-number':'payment-card-field','cc-csc':'payment-card-field'};",
  "function text(v){return String(v==null?'':v).replace(/\\s+/g,' ').trim().slice(0,60);}",
  "function attr(e,n){try{var v=e.getAttribute(n);return v==null?'':String(v);}catch(x){return '';}}",
  "function kindOf(e){if(!e||e.nodeType!==1)return null;var tag=String(e.tagName||'').toLowerCase();if(tag!=='input'&&tag!=='textarea')return null;",
  "var ty=attr(e,'type').toLowerCase();if(ty==='password')return 'password-field';",
  "var parts=attr(e,'autocomplete').toLowerCase().split(/\\s+/);for(var i=0;i<parts.length;i++){if(SENSITIVE_AC[parts[i]])return SENSITIVE_AC[parts[i]];}return null;}",
  "function visible(e){try{var r=e.getBoundingClientRect();if(r.width<=0&&r.height<=0)return false;var st=e.ownerDocument.defaultView.getComputedStyle(e);return !(st.display==='none'||st.visibility==='hidden');}catch(x){return false;}}",
  "function firstSensitive(root,onlyVisible){if(!root||!root.querySelectorAll)return null;var list=root.querySelectorAll('input,textarea');for(var i=0;i<list.length;i++){var k=kindOf(list[i]);if(k&&(!onlyVisible||visible(list[i])))return {kind:k,field:list[i]};}return null;}",
  "function labelOf(e){if(!e)return '';var l=attr(e,'aria-label');if(!l&&e.labels&&e.labels.length)l=e.labels[0].innerText||e.labels[0].textContent;if(!l)l=attr(e,'placeholder');if(!l&&/^(button|a)$/i.test(e.tagName||''))l=e.innerText||e.textContent;if(!l&&String(e.tagName||'').toLowerCase()==='input'&&/^(submit|button)$/i.test(attr(e,'type')))l=attr(e,'value');if(!l)l=attr(e,'name')||attr(e,'id');return text(l);}",
  "function formOf(e){if(!e||e.nodeType!==1)return null;if(e.form)return e.form;return e.closest?e.closest('form'):null;}",
  "var CONTROL='button,input[type=submit],input[type=button],input[type=image],input[type=reset],input[type=checkbox],input[type=radio],select,[role=button],[role=checkbox],[role=switch],[role=radio],[role=menuitem]';",
  "var BUTTON='button,input[type=submit],input[type=button],input[type=image],[role=button]';",
  "function control(e,sel){if(!e||e.nodeType!==1||!e.closest)return null;return e.closest(sel);}",
  "function isTextEntry(e){if(!e||e.nodeType!==1)return false;var tag=String(e.tagName||'').toLowerCase();if(tag==='textarea')return true;if(tag!=='input')return e.isContentEditable===true;var ty=attr(e,'type').toLowerCase();return ['','text','email','password','search','tel','url','number'].indexOf(ty)>=0;}",
  "var doc=(el&&el.ownerDocument)||document;var win=doc.defaultView||window;",
  "try{if(!win.__orvletAccountActionDocumentId){win.__orvletAccountActionDocumentId=String(Math.random()).slice(2)+String(Date.now());}}catch(x){}",
  "var base={url:String(win.location.href).split('#')[0],origin:(win.location.origin&&win.location.origin!=='null')?String(win.location.origin):'this page',documentId:String(win.__orvletAccountActionDocumentId||'')};",
  "function out(kind,target,step,form){var fp=[kind,String((target&&target.tagName)||''),attr(target,'type'),attr(target,'autocomplete'),attr(target,'name'),attr(target,'id'),form?attr(form,'action'):'',form?attr(form,'id'):'',labelOf(target)].join('|');",
  "return {sensitive:true,kind:kind,target:labelOf(target),step:step,fingerprint:fp,url:base.url,origin:base.origin,documentId:base.documentId};}",
  "var none={sensitive:false,url:base.url,origin:base.origin,documentId:base.documentId};",
  "if(spec.action==='script'){var anyField=firstSensitive(doc,false);return anyField?out('page-script-on-account-page',anyField.field,'run a page script on',formOf(anyField.field)):none;}",
  "if(!el||el.nodeType!==1){var u=Object.assign({},none);u.unresolved=true;return u;}",
  "var own=kindOf(el);var form=formOf(el);var inForm=form?firstSensitive(form,false):null;",
  "if(spec.action==='text'||spec.action==='edit-key'){return own?out(own,el,'type into',form):none;}",
  "if(spec.action==='drop'){return own?out(own,el,'drop text into',form):none;}",
  "if(spec.action==='submit'){",
  "if(form&&inForm)return out('account-form-submit',inForm.field,'press Enter in',form);",
  "if(!form&&own)return out('account-form-submit',el,'press Enter in',null);",
  "if(!form&&isTextEntry(el)){var shown=firstSensitive(doc,true);if(shown)return out('account-form-submit',shown.field,'press Enter in',null);}",
  "return none;}",
  "if(spec.action==='pointer'){",
  "if(isTextEntry(el))return none;",
  "var c=control(el,CONTROL);",
  "if(c&&form&&inForm)return out('account-form-submit',c,'click',form);",
  "var b=control(el,BUTTON);",
  "if(b&&!form){var visibleField=firstSensitive(doc,true);if(visibleField)return out('account-form-submit',b,'click',null);}",
  "return none;}",
  "return none;}",
].join("");

function targetExpression(spec: AccountActionTargetSpec): string {
  switch (spec.by) {
    case "ref":
      return `(function(){var m=window.__orvletRefs;return (m&&m.get(${JSON.stringify(spec.ref)}))||null;})()`;
    case "point":
      return `document.elementFromPoint(${JSON.stringify(spec.x)},${JSON.stringify(spec.y)})`;
    case "focus":
      // The focused element, through open shadow roots and same-origin frames.
      return "(function(){var d=document;var e=d.activeElement;for(var i=0;i<16&&e;i++){if(e.shadowRoot&&e.shadowRoot.activeElement){e=e.shadowRoot.activeElement;continue;}var t=String(e.tagName||'').toLowerCase();if(t==='iframe'||t==='frame'){var inner=null;try{inner=e.contentDocument;}catch(x){inner=null;}if(inner&&inner.activeElement){e=inner.activeElement;continue;}}break;}return e||null;})()";
    default:
      return "null";
  }
}

/** The page script for a ref, point, focus or document target (an IIFE string). */
export function accountActionClassifierScript(spec: Exclude<AccountActionTargetSpec, { by: "locator" }>): string {
  return `(function(){var classify=${ACCOUNT_ACTION_CLASSIFIER_SOURCE};return classify(${targetExpression(spec)},${JSON.stringify({ action: spec.action })});})()`;
}

/** The function for Runtime.callFunctionOn on a resolved element (`this`). */
export const ACCOUNT_ACTION_CLASSIFY_THIS_FUNCTION = `function(spec){var classify=${ACCOUNT_ACTION_CLASSIFIER_SOURCE};return classify(this,spec);}`;

/** Facts from an untrusted page value; anything malformed counts as not resolved. */
export function readAccountActionFacts(value: unknown): AccountActionFacts {
  if (!value || typeof value !== "object") return { sensitive: false, unresolved: true };
  const record = value as Record<string, unknown>;
  const str = (key: string, max: number) =>
    typeof record[key] === "string" ? (record[key] as string).slice(0, max) : undefined;
  return {
    sensitive: record.sensitive === true,
    ...(str("kind", 64) ? { kind: str("kind", 64) } : {}),
    ...(str("target", 60) !== undefined ? { target: str("target", 60) } : {}),
    ...(str("step", 60) ? { step: str("step", 60) } : {}),
    ...(str("fingerprint", 2_000) ? { fingerprint: str("fingerprint", 2_000) } : {}),
    ...(str("url", 4_000) ? { url: str("url", 4_000) } : {}),
    ...(str("origin", 300) ? { origin: str("origin", 300) } : {}),
    ...(str("documentId", 100) ? { documentId: str("documentId", 100) } : {}),
    ...(record.unresolved === true ? { unresolved: true } : {}),
  };
}
