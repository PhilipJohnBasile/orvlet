// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Served-document preparation for visual replies (specs/visual-replies.md): theme head injection,
// link confirmation shim, auto-height + live theme-sync + contained scroll + image lightbox bridge,
// web no-network CSP injection, and lightbox gallery resolution. Never mutates stored `page.html`.
import {
  blankInertHtmlMarkup,
  extractHtmlInlineImages,
  injectVisualReplyThemeHead,
  isSafeVisualReplyImageSrc,
  truncateVisualReplyLabel,
  type VisualReplyInlineImage,
  type VisualReplyTheme,
} from "@orvlet/shared/visual-replies";
import type { McpAppOpenImageRequest } from "@/artifacts/mcpAppOpenImage.js";

const LINK_BRIDGE_MARKER = "orvlet-visual-reply-link-bridge";
const LINK_BRIDGE_SCRIPT = `<script data-${LINK_BRIDGE_MARKER}>(function(){var nextId=9100;document.addEventListener("click",function(event){var target=event.target;var anchor=target&&target.closest?target.closest("a[href]"):null;if(!anchor)return;var href=anchor.href||"";if(!/^https?:/i.test(href))return;event.preventDefault();event.stopPropagation();window.parent.postMessage({jsonrpc:"2.0",id:nextId++,method:"ui/open-link",params:{url:href}},"*");},true);})();</script>`;

/**
 * The served copy of a page gains a link shim (specs/visual-replies.md): a plain agent page has no
 * MCP Apps client, and the sandbox blocks raw navigation, so an `http`/`https` anchor click is
 * stopped and asked of the host as `ui/open-link` (which confirms first).
 */
export function withVisualReplyLinkBridge(html: string): string {
  if (html.includes(LINK_BRIDGE_MARKER)) return html;
  const bodyEnd = html.toLowerCase().lastIndexOf("</body>");
  return bodyEnd >= 0 ? html.slice(0, bodyEnd) + LINK_BRIDGE_SCRIPT + html.slice(bodyEnd) : html + LINK_BRIDGE_SCRIPT;
}

const HOST_BRIDGE_MARKER = "orvlet-visual-reply-host-bridge";
const CONTAINED_SCROLL_MARKER = "orvlet-visual-reply-scroll-contain";

function buildHostBridgeScript(containScroll: boolean): string {
  const containedScrollSnippet = containScroll
    ? `if(typeof Element==="function"&&Element.prototype){` +
      `Element.prototype.scrollIntoView=function(arg){` +
      `var opts=typeof arg==="boolean"?{block:arg?"start":"end",inline:"nearest"}:(arg&&typeof arg==="object"?arg:{block:"start",inline:"nearest"});` +
      `var behavior=opts.behavior==="smooth"?"smooth":"auto";` +
      `var el=this;var parent=el.parentElement;` +
      `while(parent&&parent!==document.body&&parent!==document.documentElement){` +
      `var cs=getComputedStyle(parent);` +
      `if(/(auto|scroll|overlay)/.test(cs.overflowY)&&parent.scrollHeight>parent.clientHeight+1){` +
      `var pr=parent.getBoundingClientRect(),er=el.getBoundingClientRect();` +
      `var top=parent.scrollTop+(er.top-pr.top)-(opts.block==="center"?(pr.height-er.height)/2:opts.block==="end"?pr.height-er.height:0);` +
      `parent.scrollTo({top:Math.max(0,top),behavior:behavior});}` +
      `if(/(auto|scroll|overlay)/.test(cs.overflowX)&&parent.scrollWidth>parent.clientWidth+1){` +
      `var prx=parent.getBoundingClientRect(),erx=el.getBoundingClientRect();` +
      `var left=parent.scrollLeft+(erx.left-prx.left);` +
      `parent.scrollTo({left:Math.max(0,left),behavior:behavior});}` +
      `parent=parent.parentElement;}` +
      `};}` +
      `document.addEventListener("click",function(ev){` +
      `var t=ev.target;var label=t&&t.closest?t.closest("label"):null;` +
      `if(!label||ev.defaultPrevented)return;` +
      `var ctrl=label.control;` +
      `if(!ctrl||ctrl===t||(t&&ctrl.contains&&ctrl.contains(t)))return;` +
      `var tag=ctrl.tagName;var type=(ctrl.type||"").toLowerCase();` +
      `if(tag==="INPUT"&&(type==="checkbox"||type==="radio")){return;}` +
      `ev.preventDefault();try{ctrl.focus({preventScroll:true});}catch(_e){ctrl.focus();}` +
      `},false);`
    : "";

  const openImageSnippet =
    `function truncLabel(s){var chars=Array.from(String(s||"").trim());return chars.length>64?chars.slice(0,63).join("")+"…":chars.join("");}` +
    `document.addEventListener("click",function(ev){` +
    `if(ev.defaultPrevented)return;` +
    `var t=ev.target;if(!t||t.tagName!=="IMG")return;` +
    `if(t.closest&&t.closest("a[href],button"))return;` +
    `var clickedSrc=t.currentSrc||t.getAttribute("src")||"";` +
    `if(!clickedSrc)return;` +
    `var imgs=Array.prototype.slice.call(document.querySelectorAll("img"));` +
    `var gallery=[];var idx=0;var seen=0;` +
    `for(var i=0;i<imgs.length&&gallery.length<64;i++){` +
    `var node=imgs[i];var s=node.currentSrc||node.getAttribute("src")||"";` +
    `if(!s)continue;` +
    `if(node===t)idx=seen;` +
    `gallery.push({src:s,name:truncLabel(node.getAttribute("alt"))||("Image "+(seen+1))});` +
    `seen++;}` +
    `var payload={index:idx,images:gallery,name:gallery[idx]?gallery[idx].name:"Image"};` +
    `var msg={jsonrpc:"2.0",method:"orvlet/notifications/open-image",params:payload};` +
    `if(JSON.stringify(msg).length>180000){` +
    `msg={jsonrpc:"2.0",method:"orvlet/notifications/open-image",params:{index:idx,fallbackFromHtml:true,name:payload.name}};` +
    `}` +
    `window.parent.postMessage(msg,"*");` +
    `},false);`;

  const containAttr = containScroll ? ` data-${CONTAINED_SCROLL_MARKER}` : "";
  return (
    `<script data-${HOST_BRIDGE_MARKER}${containAttr}>(function(){` +
    `var lastH=0,timer=null;` +
    `function measure(){var d=document.documentElement,b=document.body;var h=Math.ceil(Math.max(d?d.scrollHeight:0,b?b.scrollHeight:0,b?b.offsetHeight:0));` +
    `if(h>0&&Math.abs(h-lastH)>=2){lastH=h;window.parent.postMessage({jsonrpc:"2.0",method:"ui/notifications/size-changed",params:{height:h}},"*");}}` +
    `function schedule(){if(timer)clearTimeout(timer);timer=setTimeout(function(){timer=null;measure();},60);}` +
    `window.addEventListener("message",function(e){var m=e.data;if(!m||m.jsonrpc!=="2.0"||m.method!=="ui/notifications/host-context-changed"||!m.params)return;` +
    `var r=document.documentElement;if(m.params.theme==="light"||m.params.theme==="dark"){r.style.colorScheme=m.params.theme;}` +
    `var vars=m.params.styles&&m.params.styles.variables;if(vars&&typeof vars==="object"){for(var k in vars){if(/^--[a-z0-9-]+$/i.test(k)&&typeof vars[k]==="string"){r.style.setProperty(k,vars[k]);}}}});` +
    containedScrollSnippet +
    openImageSnippet +
    `if(typeof ResizeObserver==="function"){var ro=new ResizeObserver(schedule);if(document.documentElement)ro.observe(document.documentElement);if(document.body)ro.observe(document.body);}` +
    `window.addEventListener("load",schedule);if(document.fonts&&document.fonts.ready){document.fonts.ready.then(schedule,function(){});}schedule();` +
    `})();</script>`
  );
}

/**
 * Prepares the served sandbox copy of a visual reply: injects Orvlet's theme CSS variables before
 * author styles, adds live theme-sync + auto-height measurement + contained scrolling + image
 * click-to-lightbox, and attaches the link confirmation shim. Never mutates stored `page.html`.
 */
export function prepareVisualReplyDocumentHtml(
  html: string,
  theme: VisualReplyTheme,
  options?: { containScroll?: boolean },
): string {
  const themed = injectVisualReplyThemeHead(html, theme);
  const withLink = withVisualReplyLinkBridge(themed);
  if (withLink.includes(HOST_BRIDGE_MARKER)) return withLink;
  const hostScript = buildHostBridgeScript(options?.containScroll !== false);
  const bodyEnd = withLink.toLowerCase().lastIndexOf("</body>");
  return bodyEnd >= 0
    ? withLink.slice(0, bodyEnd) + hostScript + withLink.slice(bodyEnd)
    : withLink + hostScript;
}

const WEB_SANDBOX_CSP_META =
  `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:;">`;

/**
 * Prepares a visual reply for an opaque-origin `<iframe sandbox="allow-scripts allow-forms">`
 * fallback in non-desktop web builds by injecting a strict zero-network CSP meta tag into `<head>`.
 */
export function buildWebSandboxVisualReplyHtml(
  html: string,
  theme: VisualReplyTheme,
  options?: { containScroll?: boolean },
): string {
  const prepared = prepareVisualReplyDocumentHtml(html, theme, options);
  if (prepared.includes('http-equiv="Content-Security-Policy"')) return prepared;
  const searchable = blankInertHtmlMarkup(prepared);
  const headOpen = /<head(?:\s(?:[^"'>]|"[^"]*"|'[^']*')*)?>/iu.exec(searchable);
  if (headOpen) {
    const at = headOpen.index + headOpen[0].length;
    return prepared.slice(0, at) + WEB_SANDBOX_CSP_META + prepared.slice(at);
  }
  return `${WEB_SANDBOX_CSP_META}${prepared}`;
}

/** Resolves an in-page image click request into `ImagePreviewDialog` items and initial index. */
export function resolveVisualReplyOpenImageGallery(
  pageHtml: string,
  request: McpAppOpenImageRequest,
): { items: Array<{ alt: string; filename: string; src: string }>; initialIndex: number } | null {
  let rawImages: VisualReplyInlineImage[] = [];
  if (request.images && request.images.length > 0 && !request.fallbackFromHtml) {
    rawImages = request.images
      .filter((entry) => isSafeVisualReplyImageSrc(entry.src))
      .map((entry, idx) => ({
        src: entry.src,
        name: truncateVisualReplyLabel(entry.name) || `Image ${idx + 1}`,
      }));
  }
  if (rawImages.length === 0) {
    rawImages = extractHtmlInlineImages(pageHtml);
  }
  if (rawImages.length === 0 && request.src && isSafeVisualReplyImageSrc(request.src)) {
    rawImages = [{ src: request.src, name: truncateVisualReplyLabel(request.name ?? "") || "Image" }];
  }
  if (rawImages.length === 0) return null;
  const initialIndex =
    request.index !== undefined && request.index >= 0 && request.index < rawImages.length
      ? request.index
      : 0;
  return {
    items: rawImages.map((entry) => ({
      alt: entry.name,
      filename: entry.name,
      src: entry.src,
    })),
    initialIndex,
  };
}
