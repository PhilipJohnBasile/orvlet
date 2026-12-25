// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Static member pages of the LAN member relay (specs/lan-member-relay.md): HTML, CSS and one
// dependency-free script per feature, served with a strict content security policy. The code comes
// from the invitation's `#code=` fragment; a browser cannot pin the certificate, so the page asks the
// person to compare the fingerprint the other Mac shows.
import type { LanRelayFeature } from "@orvlet/shared";

const CSS = `:root{color-scheme:light dark;font-family:-apple-system,system-ui,sans-serif;font-size:15px}
body{margin:0 auto;max-width:720px;padding:16px;background:Canvas;color:CanvasText}
h1{font-size:20px;margin:0 0 8px}h2{font-size:16px;margin:20px 0 6px}
section{border:1px solid color-mix(in srgb,CanvasText 18%,transparent);border-radius:8px;padding:12px;margin:12px 0}
label{display:block;margin:6px 0}input,select,textarea,button{font:inherit}button{margin:4px 6px 4px 0;padding:4px 12px}
.muted{opacity:.7}.error{color:#c0392b}.note{font-size:13px}blockquote{margin:6px 0;padding-left:10px;border-left:3px solid color-mix(in srgb,CanvasText 30%,transparent)}
table{border-collapse:collapse}td,th{padding:4px 8px;text-align:left;border-bottom:1px solid color-mix(in srgb,CanvasText 12%,transparent)}`;

const COMMON = `const api=async(path,opts={})=>{const r=await fetch('/api/v1/'+path,{method:opts.method||'GET',headers:Object.assign({'Content-Type':'application/json'},state.token?{Authorization:'Bearer '+state.token}:{}),body:opts.body?JSON.stringify(opts.body):undefined});const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||('Error '+r.status));return j};
const state={token:null,version:null};const el=(t,a={},...c)=>{const e=document.createElement(t);for(const[k,v]of Object.entries(a)){if(k==='onclick')e.onclick=v;else if(k==='text')e.textContent=v;else e.setAttribute(k,v)}for(const x of c)e.append(x);return e};
const root=document.getElementById('app');const say=(m,cls='error')=>{const p=document.getElementById('msg');p.textContent=m;p.className=cls};
async function join(){const code=new URLSearchParams(location.hash.slice(1)).get('code')||document.getElementById('code').value;try{const j=await api('join',{method:'POST',body:{code}});state.token=j.token;history.replaceState(null,'',location.pathname);await render();poll()}catch(e){say(e.message)}}
async function poll(){for(;;){try{const j=await api('events'+(state.version===null?'':'?after='+state.version));if(state.version!==null&&j.version!==state.version)await render();state.version=j.version}catch(e){say(e.message);return}}}
function start(){root.append(el('p',{class:'muted note',text:'Compare the fingerprint the other Mac shows with the one in your invitation before you continue.'}),el('label',{},'Code ',el('input',{id:'code',autocomplete:'off'})),el('button',{onclick:join,text:'Join'}));if(location.hash.includes('code='))join()}`;

const GUARDIAN = `${COMMON}
async function render(){const v=await api('view');root.replaceChildren();root.append(el('h1',{text:'Guardian link with '+v.learnerName}),el('p',{text:'Status: '+v.status+(v.unlinkNotice==='notify'?' · You are told if the link ends.':' · You are not told if the link ends.')}));
const s=el('section');s.append(el('h2',{text:'What you can change'}));for(const x of v.scope.canChange)s.append(el('div',{text:'• '+x}));s.append(el('h2',{text:'What you never see'}));for(const x of v.scope.neverSees)s.append(el('div',{text:'• '+x}));root.append(s);
if(v.status==='invited'){root.append(el('button',{onclick:async()=>{try{await api('accept',{method:'POST',body:{}});await render()}catch(e){say(e.message)}},text:'Accept the link'}));return}
for(const n of v.notices)if(n.kind==='unlinked')root.append(el('p',{class:'error',text:n.text}));if(v.status!=='linked')return;
const p=el('section');p.append(el('h2',{text:'Controls (revision '+v.policy.revision+')'}));const sel=(k,opts)=>{const s=el('select',{id:k});for(const o of opts){const op=el('option',{value:o,text:o});if(v.policy.controls[k]===o)op.selected=true;s.append(op)}return el('label',{},k+' ',s)};
p.append(sel('voice',['allowed','off']),sel('memory',['allowed','off']),sel('images',['allowed','off']),sel('study',['optional','required']));const qs=el('input',{id:'qs',placeholder:'21:00',value:v.policy.quietHours?v.policy.quietHours.start:''});const qe=el('input',{id:'qe',placeholder:'07:00',value:v.policy.quietHours?v.policy.quietHours.end:''});p.append(el('label',{},'Quiet hours from ',qs,' to ',qe));
p.append(el('button',{onclick:async()=>{const g=k=>document.getElementById(k).value;const quiet=qs.value&&qe.value?{start:qs.value,end:qe.value}:null;try{await api('policy',{method:'POST',body:{expectedRevision:v.policy.revision,controls:{voice:g('voice'),memory:g('memory'),images:g('images'),study:g('study')},quietHours:quiet}});await render();say('Saved.','muted')}catch(e){say(e.message)}},text:'Save'}));
if(v.canUndo)p.append(el('button',{onclick:async()=>{try{await api('policy/undo',{method:'POST',body:{expectedRevision:v.policy.revision}});await render()}catch(e){say(e.message)}},text:'Undo last change'}));
p.append(el('button',{onclick:async()=>{if(!confirm('End the guardian link?'))return;try{await api('unlink',{method:'POST',body:{}});say('The link ended.','muted')}catch(e){say(e.message)}},text:'End the link'}));root.append(p)}
start()`;

const LESSON = `${COMMON}
async function render(){const v=await api('view');root.replaceChildren();root.append(el('h1',{text:v.lesson.title}),el('p',{class:'muted',text:'Teacher: '+v.lesson.teacherName+' · revision '+v.lesson.revision}));
const sc=el('section');sc.append(el('h2',{text:'Who sees what'}));for(const x of v.scope.text)sc.append(el('div',{text:'• '+x}));root.append(sc);
if(v.you.role==='observer'){const t=el('table');t.append(el('tr',{},el('th',{text:'Learner'}),el('th',{text:'Track'}),el('th',{text:'Attempted'}),el('th',{text:'Matched'})));for(const s of v.summaries)t.append(el('tr',{},el('td',{text:s.name}),el('td',{text:s.trackName}),el('td',{text:s.attempted+' of '+s.items}),el('td',{text:String(s.matched)})));root.append(t);return}
if(!v.track){root.append(el('p',{text:'Your teacher has not given you a track yet.'}));return}root.append(el('h2',{text:v.track.name}),el('p',{text:v.track.goal}),el('p',{class:'muted note',text:v.provisionalNote}));
for(const item of v.track.items){const s=el('section');s.append(el('div',{text:item.prompt}),el('blockquote',{text:item.source.quote}));const latest=v.progress.filter(p=>p.itemId===item.id&&!p.earlierRevision&&p.state==='current').pop();if(latest){s.append(el('div',{text:'Your answer: '+latest.answer}),el('div',{text:latest.feedback.text}));if(latest.teacherNote)s.append(el('div',{text:'Teacher\\u2019s note: '+latest.teacherNote}))}
const a=el('input',{placeholder:'Your answer'});s.append(a,el('button',{onclick:async()=>{try{await api('submit',{method:'POST',body:{itemId:item.id,answer:a.value,lessonRevision:v.lesson.revision}});await render()}catch(e){say(e.message);await render()}},text:'Check'}));root.append(s)}}
start()`;

function page(title: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><link rel="stylesheet" href="/style.css"></head><body><main id="app"></main><p id="msg" role="status"></p><script src="/app.js"></script></body></html>`;
}

export function lanRelayAssets(feature: LanRelayFeature): Record<string, { contentType: string; body: string }> {
  return {
    "/": { contentType: "text/html; charset=utf-8", body: page(feature === "guardian" ? "Orvlet guardian link" : "Orvlet lesson") },
    "/style.css": { contentType: "text/css; charset=utf-8", body: CSS },
    "/app.js": { contentType: "text/javascript; charset=utf-8", body: feature === "guardian" ? GUARDIAN : LESSON },
  };
}
