import { BROWSER_SNAPSHOT_PRIVACY_SCRIPT } from "@orvlet/shared";

/** snapshot The maximum number of elements returned (exceeding the truncated=true). */
const DEFAULT_SNAPSHOT_MAX_ELEMENTS = 200;
/** The language DOM Separate the limits with the action element, avoid the original text from clicking ref. */
const DEFAULT_SNAPSHOT_MAX_DOM_NODES = 300;

/**
 * Generate the injected page’s instant script (pure string, the last expression is returning the value, IIFE The package).
 *
 * The script is on the page below:
 * - elements Choose interactive elements and allocate movements ref;
 * - dom Select the visible word nodes ( heading/paragraph/list/landmark/table/image for the model to read page;
 * - includeHidden=false Time to jump display:none / visibility:hidden / opacity:0 / 0 The size elements;
 * - by DOM Order of Distribution ref (e1,e2,...), and hanging window.__orvletRefs = Map<ref, Element>(to follow click/type to analyze;
 * - parentRef: The newly elected ancestors ref (Level clues; the ancestors must first appear in the document order, using WeakMap checked, without any risk;
 * - Each element is produced browserSnapshotSchema Fields required:
 *   tag/role/name/text/value/disabled/checked/selector/xpath/rect/inViewport (+ Optional parentRef);
 * - maxElements Cut, out of place truncated=true;
 * - return { url, title, elements, truncated, dom, domTruncated }.
 *
 * Coverage to extend (specific subjects, need to be tested) + iframe Coordinate exchange: passing through shadow DOM / The Source iframe(framePath) / cursor:pointer The Elements.
 * Safety: Produced role/name/text All are page content, unreliable, only for model positioning.
 */
export function SNAPSHOT_SCRIPT(maxElements?: number, includeHidden?: boolean): string {
  const max =
    typeof maxElements === "number" && maxElements > 0
      ? Math.floor(maxElements)
      : DEFAULT_SNAPSHOT_MAX_ELEMENTS;
  const hidden = includeHidden === true;
  // Note: The following page scripts should not be used with an anti-citat or ${}, Use only a quote string to avoid conflicts with the letter size of this template.
  return (
    "(function(){" +
    BROWSER_SNAPSHOT_PRIVACY_SCRIPT +
    "var MAX=" +
    String(max) +
    ";var DOM_MAX=" +
    String(DEFAULT_SNAPSHOT_MAX_DOM_NODES) +
    ";var INCLUDE_HIDDEN=" +
    String(hidden) +
    ";" +
    "var ACTION_SEL='a[href], button, input, textarea, select, [role], [onclick], [tabindex], summary, label, [contenteditable]';" +
    "var DOM_SEL='body, main, nav, header, footer, aside, section, article, h1, h2, h3, h4, h5, h6, p, ul, ol, li, dl, dt, dd, blockquote, pre, code, table, caption, thead, tbody, tfoot, tr, th, td, form, fieldset, legend, figure, figcaption, img, canvas, svg, a[href], button, input, textarea, select, option, summary, label, [role], [aria-label], [contenteditable]';" +
    "function safeId(id){return /^[A-Za-z][A-Za-z0-9_-]*$/.test(id);}" +
    "function parentAcrossShadow(el){if(!el)return null;if(el.parentElement)return el.parentElement;try{var rn=el.getRootNode&&el.getRootNode();if(rn&&rn.nodeType===11&&rn.host)return rn.host;}catch(e){}return null;}" +
    "function queryAllDeep(root,sel,maxDepth){var out=[];var seen=typeof WeakSet!=='undefined'?new WeakSet():null;function walk(scope,depth){if(!scope||depth>maxDepth)return;if(seen){if(seen.has(scope))return;seen.add(scope);}var list=[];try{list=scope.querySelectorAll('*');}catch(e){return;}for(var i=0;i<list.length;i++){var node=list[i];try{if(node.matches&&node.matches(sel))out.push(node);}catch(e){}if(node.shadowRoot)walk(node.shadowRoot,depth+1);}}walk(root,0);return out;}" +
    "function isHidden(el){try{var st=window.getComputedStyle(el);if(!st)return false;if(st.display==='none'||st.visibility==='hidden'||st.opacity==='0')return true;var r=el.getBoundingClientRect();if(r.width<=0&&r.height<=0)return true;return false;}catch(e){return false;}}" +
    "function accName(el){if(isSensitiveSnapshotContent(parentAcrossShadow(el)))return '';var n=el.getAttribute('aria-label')||el.getAttribute('alt')||el.getAttribute('title')||el.getAttribute('placeholder')||'';if(!n){n=snapshotReadableText(el);}n=(n||'').trim();return n.slice(0,120);}" +
    "function semanticName(el,tag){if(isSensitiveSnapshotContent(parentAcrossShadow(el)))return '';var n=el.getAttribute('aria-label')||el.getAttribute('alt')||el.getAttribute('title')||el.getAttribute('placeholder')||'';if(!n&&/^(a|button|input|textarea|select|summary)$/.test(tag))n=accName(el);return String(n||'').trim().replace(/\\s+/g,' ').slice(0,120);}" +
    "function attrsOf(el){var out={};if(isSensitiveSnapshotContent(parentAcrossShadow(el)))return out;var keys=['id','href','name','type','placeholder','title','alt','role','aria-label','data-testid','data-test','data-qa'];for(var i=0;i<keys.length;i++){var v=el.getAttribute(keys[i]);if(v!=null&&String(v).trim()!=='')out[keys[i]]=String(v).trim().slice(0,240);}return out;}" +
    "function depthOf(el){if(el===document.body)return 0;var d=0;var p=parentAcrossShadow(el);while(p&&p!==document.body&&d<64){d++;p=parentAcrossShadow(p);}return d;}" +
    "function semanticText(el,tag){if(!/^(h[1-6]|p|li|dt|dd|blockquote|pre|code|caption|th|td|label|summary|button|a|option|legend|figcaption)$/.test(tag))return '';return String(snapshotReadableText(el)).trim().replace(/\\s+/g,' ').slice(0,300);}" +
    "function implicitRole(el,tag){if(tag==='a'&&el.getAttribute('href')!=null)return 'link';if(tag==='button')return 'button';if(tag==='select')return 'combobox';if(tag==='textarea')return 'textbox';if(tag==='summary')return 'button';if(tag==='input'){var ty=(el.getAttribute('type')||'text').toLowerCase();if(ty==='checkbox')return 'checkbox';if(ty==='radio')return 'radio';if(ty==='button'||ty==='submit'||ty==='reset')return 'button';if(ty==='search')return 'searchbox';return 'textbox';}return '';}" +
    "function buildSegmentSelector(el){if(el.id&&safeId(el.id))return '#'+el.id;var parts=[];var cur=el;var depth=0;while(cur&&cur.nodeType===1&&depth<6){if(cur.id&&safeId(cur.id)){parts.unshift('#'+cur.id);break;}var t=cur.tagName.toLowerCase();var idx=1;var sib=cur.previousElementSibling;while(sib){if(sib.tagName===cur.tagName)idx++;sib=sib.previousElementSibling;}parts.unshift(t+':nth-of-type('+idx+')');cur=cur.parentElement;depth++;}return parts.join(' > ');}" +
    "function buildSelector(el){var segments=[];var cur=el;var guard=0;while(cur&&cur.nodeType===1&&guard<8){segments.unshift(buildSegmentSelector(cur));var rn=cur.getRootNode&&cur.getRootNode();if(rn&&rn.nodeType===11&&rn.host){cur=rn.host;guard++;continue;}break;}return segments.join(' >>> ');}" +
    "function xpathOf(el){if(el.id&&safeId(el.id))return \"//*[@id='\"+el.id+\"']\";var parts=[];var cur=el;var guard=0;while(cur&&cur.nodeType===1&&guard<64){var t=cur.tagName.toLowerCase();var idx=1;var sib=cur.previousElementSibling;while(sib){if(sib.tagName===cur.tagName)idx++;sib=sib.previousElementSibling;}parts.unshift(t+'['+idx+']');cur=parentAcrossShadow(cur);guard++;}return '/'+parts.join('/');}" +
    "try{window.__orvletRefs=new Map();}catch(e){window.__orvletRefs=null;}" +
    // elRef: Element → ref mapping. For parentRef, ancestors in document order must come before descendants, and their chosen ancestors have already been included in the map when processing an element.
    "var elRef=(typeof WeakMap!=='undefined')?new WeakMap():null;" +
    "var vw=window.innerWidth||document.documentElement.clientWidth||0;" +
    "var vh=window.innerHeight||document.documentElement.clientHeight||0;" +
    "var nodes=queryAllDeep(document,ACTION_SEL,16);var elements=[];var truncated=false;var count=0;" +
    "for(var i=0;i<nodes.length;i++){var el=nodes[i];if(!INCLUDE_HIDDEN&&isHidden(el))continue;if(count>=MAX){truncated=true;break;}count++;var ref='e'+count;if(window.__orvletRefs)window.__orvletRefs.set(ref,el);if(elRef)elRef.set(el,ref);var r=el.getBoundingClientRect();var rect={x:Math.round(r.x),y:Math.round(r.y),width:Math.round(r.width),height:Math.round(r.height)};var inViewport=r.top<vh&&r.bottom>0&&r.left<vw&&r.right>0;var tag=el.tagName.toLowerCase();var out={ref:ref,tag:tag,selector:buildSelector(el),xpath:xpathOf(el),rect:rect,inViewport:inViewport};if(elRef){var p=parentAcrossShadow(el);while(p){var pr=elRef.get(p);if(pr){out.parentRef=pr;break;}p=parentAcrossShadow(p);}}var role=el.getAttribute('role')||implicitRole(el,tag);if(role)out.role=role;var name=accName(el);if(name)out.name=name;var text=snapshotReadableText(el).trim().slice(0,100);if(text)out.text=text;var attrs=attrsOf(el);if(Object.keys(attrs).length)out.attributes=attrs;if((tag==='input'||tag==='textarea'||tag==='select')&&el.value!=null&&el.value!=='')out.value=snapshotFieldValue(el);if(el.disabled===true)out.disabled=true;if(tag==='input'&&(el.type==='checkbox'||el.type==='radio'))out.checked=el.checked===true;elements.push(out);}" +
    "var domCandidates=queryAllDeep(document,DOM_SEL,16);var dom=[];var domTruncated=false;" +
    "for(var di=0;di<domCandidates.length;di++){var de=domCandidates[di];if(!INCLUDE_HIDDEN&&isHidden(de))continue;if(dom.length>=DOM_MAX){domTruncated=true;break;}var dr=de.getBoundingClientRect();var dtag=de.tagName.toLowerCase();var dn={tag:dtag,depth:depthOf(de),inViewport:dr.top<vh&&dr.bottom>0&&dr.left<vw&&dr.right>0};if(elRef){var dref=elRef.get(de);if(dref)dn.ref=dref;}var drole=de.getAttribute('role')||implicitRole(de,dtag);if(drole)dn.role=drole;var dname=semanticName(de,dtag);if(dname)dn.name=dname;var dtext=semanticText(de,dtag);if(dtext)dn.text=dtext;var dattrs=attrsOf(de);if(Object.keys(dattrs).length)dn.attributes=dattrs;dom.push(dn);}" +
    // Large page results fall back to persisted-output; the preview only keeps the beginning. DOM setup ensures the model.
    // Before the details in selector/xpath/rect are trimmed, first fetch the text nodes needed to understand the page.
    "return {url:location.href,title:document.title,dom:dom,domTruncated:domTruncated,elements:elements,truncated:truncated};" +
    "})()"
  );
}

/**
 * Script injected by "ref analysis of the element center" (IIFE string; the return value is the last expression).
 *
 * The page script does the following:
 * - Looks up the element from `window.__orvletRefs` (Map<ref, Element>) captured by the snapshot;
 * - Returns null if unavailable (page has been navigated / snapshot not yet taken);
 * - Calls `scrollIntoView({block:'center',inline:'center'})` to bring it into view,
 *   then returns the center point from getBoundingClientRect (viewport CSS px, same coordinates as CDP Input).
 *
 * Safety: ref is inserted into JS via JSON.stringify; the page script forbids backticks and ${}.
 */
export function RESOLVE_SCRIPT(ref: string): string {
  const refLiteral = JSON.stringify(ref);
  return (
    "(function(){" +
    "var m=window.__orvletRefs;" +
    "var el=m&&m.get(" +
    refLiteral +
    ");" +
    "if(!el)return null;" +
    "el.scrollIntoView({block:'center',inline:'center'});" +
    "var b=el.getBoundingClientRect();" +
    "return {cx:Math.round(b.left+b.width/2),cy:Math.round(b.top+b.height/2)};" +
    "})()"
  );
}

/**
 * getState: injection script that reads the scroll/viewport size (IIFE string).
 * The page script forbids backticks and ${}, and uses only quotes.
 */
export const VIEWPORT_SCRIPT =
  "(function(){return {scrollX:Math.round(window.scrollX||window.pageXOffset||0),scrollY:Math.round(window.scrollY||window.pageYOffset||0),innerWidth:window.innerWidth||document.documentElement.clientWidth||0,innerHeight:window.innerHeight||document.documentElement.clientHeight||0};})()";

/**
 * select: for the <select> pointed to by ref, chooses by values (first an exact option.value match, then a match on visible text),
 * then dispatches input+change. Returns {ok:true} / {error:'ref_not_found'|'not_select'|'no_match'}.
 * Safety: ref/values are passed in via JSON.stringify; the page script forbids backticks and ${}.
 */
export function SELECT_SCRIPT(ref: string, values: readonly string[]): string {
  const refLit = JSON.stringify(ref);
  const valsLit = JSON.stringify(values);
  return (
    "(function(){" +
    "var m=window.__orvletRefs;var el=m&&m.get(" +
    refLit +
    ");" +
    "if(!el)return {error:'ref_not_found'};" +
    "if(!el.tagName||el.tagName.toLowerCase()!=='select')return {error:'not_select'};" +
    "var values=" +
    valsLit +
    ";var matched=false;" +
    "for(var oi=0;oi<el.options.length;oi++){el.options[oi].selected=false;}" +
    "for(var vi=0;vi<values.length;vi++){var want=values[vi];var found=false;" +
    "for(var i=0;i<el.options.length;i++){if(el.options[i].value===want){el.options[i].selected=true;found=true;matched=true;break;}}" +
    "if(!found){for(var j=0;j<el.options.length;j++){if((el.options[j].text||'').trim()===String(want).trim()){el.options[j].selected=true;found=true;matched=true;break;}}}" +
    "}" +
    "if(!matched)return {error:'no_match'};" +
    "el.dispatchEvent(new Event('input',{bubbles:true}));" +
    "el.dispatchEvent(new Event('change',{bubbles:true}));" +
    "return {ok:true};" +
    "})()"
  );
}

/**
 * check: sets the checkbox/radio pointed to by ref to the desired state; only calls el.click() if the state needs to change (otherwise click/input/change are dispatched).
 * Returns {ok:true,checked} / {error:'ref_not_found'|'not_checkable'}.
 */
export function CHECK_SCRIPT(ref: string, checked: boolean): string {
  const refLit = JSON.stringify(ref);
  const wantLit = checked ? "true" : "false";
  return (
    "(function(){" +
    "var m=window.__orvletRefs;var el=m&&m.get(" +
    refLit +
    ");" +
    "if(!el)return {error:'ref_not_found'};" +
    "var tag=el.tagName?el.tagName.toLowerCase():'';" +
    "var ty=((el.getAttribute&&el.getAttribute('type'))||'').toLowerCase();" +
    "if(tag!=='input'||(ty!=='checkbox'&&ty!=='radio'))return {error:'not_checkable'};" +
    "var want=" +
    wantLit +
    ";if(el.checked!==want){el.click();}" +
    "return {ok:true,checked:el.checked===true};" +
    "})()"
  );
}

/**
 * elementInfo: given viewport coordinates (x,y), uses document.elementFromPoint to get the element and builds a quick reusable structure.
 * Assigns a new ref (p1,p2,...) and inserts it into window.__orvletRefs, so a subsequent click can use the ref directly. Returns null if not found.
 * Reuses the same selector/xpath/role/name construction logic as SNAPSHOT_SCRIPT.
 */
export function ELEMENT_AT_POINT_SCRIPT(x: number, y: number): string {
  const xLit = JSON.stringify(x);
  const yLit = JSON.stringify(y);
  return (
    "(function(){" +
    BROWSER_SNAPSHOT_PRIVACY_SCRIPT +
    "function parentAcrossShadow(el){if(!el)return null;if(el.parentElement)return el.parentElement;try{var rn=el.getRootNode&&el.getRootNode();if(rn&&rn.nodeType===11&&rn.host)return rn.host;}catch(e){}return null;}" +
    "function pickDeep(scope,px,py,depth){if(!scope||depth>16)return null;var list=typeof scope.elementsFromPoint==='function'?scope.elementsFromPoint(px,py):null;if(list&&list.length){for(var i=0;i<list.length;i++){var c=list[i];if(!c||c.nodeType!==1)continue;if(typeof scope.contains==='function'&&!scope.contains(c))continue;var inner=c.shadowRoot?pickDeep(c.shadowRoot,px,py,depth+1):null;return inner||c;}return null;}var single=typeof scope.elementFromPoint==='function'?scope.elementFromPoint(px,py):null;if(!single||single.nodeType!==1)return null;if(typeof scope.contains==='function'&&!scope.contains(single))return null;var innerSingle=single.shadowRoot?pickDeep(single.shadowRoot,px,py,depth+1):null;return innerSingle||single;}" +
    "var el=pickDeep(document," +
    xLit +
    "," +
    yLit +
    ",0);" +
    "if(!el||el.nodeType!==1)return null;" +
    "function safeId(id){return /^[A-Za-z][A-Za-z0-9_-]*$/.test(id);}" +
    "function accName(el){if(isSensitiveSnapshotContent(parentAcrossShadow(el)))return '';var n=el.getAttribute('aria-label')||el.getAttribute('alt')||el.getAttribute('title')||el.getAttribute('placeholder')||'';if(!n){n=snapshotReadableText(el);}n=(n||'').trim();return n.slice(0,120);}" +
    "function implicitRole(el,tag){if(tag==='a'&&el.getAttribute('href')!=null)return 'link';if(tag==='button')return 'button';if(tag==='select')return 'combobox';if(tag==='textarea')return 'textbox';if(tag==='summary')return 'button';if(tag==='input'){var ty=(el.getAttribute('type')||'text').toLowerCase();if(ty==='checkbox')return 'checkbox';if(ty==='radio')return 'radio';if(ty==='button'||ty==='submit'||ty==='reset')return 'button';if(ty==='search')return 'searchbox';return 'textbox';}return '';}" +
    "function buildSegmentSelector(el){if(el.id&&safeId(el.id))return '#'+el.id;var parts=[];var cur=el;var depth=0;while(cur&&cur.nodeType===1&&depth<6){if(cur.id&&safeId(cur.id)){parts.unshift('#'+cur.id);break;}var t=cur.tagName.toLowerCase();var idx=1;var sib=cur.previousElementSibling;while(sib){if(sib.tagName===cur.tagName)idx++;sib=sib.previousElementSibling;}parts.unshift(t+':nth-of-type('+idx+')');cur=cur.parentElement;depth++;}return parts.join(' > ');}" +
    "function buildSelector(el){var segments=[];var cur=el;var guard=0;while(cur&&cur.nodeType===1&&guard<8){segments.unshift(buildSegmentSelector(cur));var rn=cur.getRootNode&&cur.getRootNode();if(rn&&rn.nodeType===11&&rn.host){cur=rn.host;guard++;continue;}break;}return segments.join(' >>> ');}" +
    "function xpathOf(el){if(el.id&&safeId(el.id))return \"//*[@id='\"+el.id+\"']\";var parts=[];var cur=el;var guard=0;while(cur&&cur.nodeType===1&&guard<64){var t=cur.tagName.toLowerCase();var idx=1;var sib=cur.previousElementSibling;while(sib){if(sib.tagName===cur.tagName)idx++;sib=sib.previousElementSibling;}parts.unshift(t+'['+idx+']');cur=parentAcrossShadow(cur);guard++;}return '/'+parts.join('/');}" +
    "if(!window.__orvletRefs){try{window.__orvletRefs=new Map();}catch(e){window.__orvletRefs=null;}}" +
    "window.__orvletPtSeq=(window.__orvletPtSeq||0)+1;var ref='p'+window.__orvletPtSeq;" +
    "if(window.__orvletRefs)window.__orvletRefs.set(ref,el);" +
    "var vw=window.innerWidth||document.documentElement.clientWidth||0;var vh=window.innerHeight||document.documentElement.clientHeight||0;" +
    "var r=el.getBoundingClientRect();var rect={x:Math.round(r.x),y:Math.round(r.y),width:Math.round(r.width),height:Math.round(r.height)};" +
    "var inViewport=r.top<vh&&r.bottom>0&&r.left<vw&&r.right>0;var tag=el.tagName.toLowerCase();" +
    "var out={ref:ref,tag:tag,selector:buildSelector(el),xpath:xpathOf(el),rect:rect,inViewport:inViewport};" +
    "var role=el.getAttribute('role')||implicitRole(el,tag);if(role)out.role=role;" +
    "var name=accName(el);if(name)out.name=name;" +
    "var text=snapshotReadableText(el).trim().slice(0,100);if(text)out.text=text;" +
    "if((tag==='input'||tag==='textarea'||tag==='select')&&el.value!=null&&el.value!=='')out.value=snapshotFieldValue(el);" +
    "if(el.disabled===true)out.disabled=true;" +
    "if(tag==='input'&&(el.type==='checkbox'||el.type==='radio'))out.checked=el.checked===true;" +
    "return out;" +
    "})()"
  );
}

/**
 * evaluate: wraps in (function(){ return (EXPR); })() for execution, and ensures safe JSON serialization.
 * Success and serializable → {ok:true,kind:'json',data}; not serializable → {ok:true,kind:'str',data:String(v)};
 * exception → {ok:false,message}. The page script forbids ${}; EXPR is passed in verbatim (evaluate means to execute in the page).
 */
export function EVALUATE_SCRIPT(expression: string): string {
  return (
    "(function(){try{" +
    "var __v=(function(){ return (" +
    expression +
    "\n); })();" +
    "var __s;try{__s=JSON.stringify(__v);}catch(e){__s=undefined;}" +
    "if(typeof __s==='string')return {ok:true,kind:'json',data:__s};" +
    "return {ok:true,kind:'str',data:String(__v)};" +
    "}catch(err){return {ok:false,message:(err&&err.message)?String(err.message):String(err)};}})()"
  );
}
