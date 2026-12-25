import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {ManagedEngineUpdates} from "../src/settings/local-models/ManagedEngineUpdates.js";
import {managedEngineRecipe} from "@orvlet/shared/managed-engine-installs";
test("official update UI separates installed/latest, reviewed updates, pending/external and unknown states",()=>{
 const r=managedEngineRecipe("llama.cpp");const rev=r.revisions.at(-1)!;
 const controller={api:{checkForUpdates:async()=>{}},status:{engines:[{engine:"llama.cpp",current:{tag:"v0.7.0"}}],updates:{revision:2,checking:false,rows:[{id:"llama.cpp",name:"llama.cpp",management:"managed",channel:"preview",state:"checked",installed:{tag:"v0.7.0",commit:"old"},latest:{tag:rev.tag,commit:rev.commit,url:"https://github.com/ggml-org/llama.cpp/releases/tag/"+rev.tag},comparison:"newer",resolvedRevision:rev,externalPaths:["/external/llama-server"],message:"Reviewed."},{id:"exo",name:"exo",management:"not-managed",state:"offline",externalPaths:[],message:"Offline: no request sent."}]}}};
 const html=renderToStaticMarkup(<ManagedEngineUpdates controller={controller as never} onPreview={()=>{}}/>);
 assert.match(html,/Beta \/ Preview \/ RC/u);assert.match(html,/Nightly \/ Development/u);assert.match(html,/less reliable/u);assert.match(html,/Check for updates/u);assert.match(html,/Managed installed: v0.7.0/u);assert.match(html,new RegExp('Update to '+rev.tag.replaceAll('.','\\.')));assert.match(html,/External PATH install/u);assert.match(html,/Not managed/u);assert.match(html,/Unknown · offline/u);assert.doesNotMatch(html,/Up to date/u);
});

test("external UI shows distinct owners, exact versions, owner lag and manual update limitations",()=>{
 const copies=[{engine:"rapid-mlx",name:"Rapid-MLX",installId:"uv",location:"/tools/rapid-mlx",owner:"uv-tool",version:"1.0.4",channel:"stable",updateAvailable:false,updateMessage:"Current owner version.",instructions:"https://pypi.org/project/rapid-mlx/",dependencies:[]},{engine:"rapid-mlx",name:"Rapid-MLX",installId:"brew",location:"/brew/Cellar/rapid-mlx",owner:"homebrew-formula",version:"1.0.3",ownerLatest:"1.0.3",channel:"stable",updateAvailable:false,comparison:"newer",updateMessage:"Upstream is newer; this formula already has its owner-supported version.",instructions:"https://formulae.brew.sh/formula/rapid-mlx",dependencies:[]},{engine:"bionic",name:"Bionic desktop",installId:"bionic",location:"/Applications/Bionic.app",owner:"manual-app",version:"1.1.10+8",channel:"stable",updateAvailable:false,updateMessage:"Update method not implemented: use this signed app's official updater.",instructions:"https://lmstudio.ai/",dependencies:[]}];
 const html=renderToStaticMarkup(<ManagedEngineUpdates controller={{api:{},status:{engines:[],updates:{revision:1,checking:false,rows:[],external:{copies,errors:[]}}}} as never} onPreview={()=>{}}/>);
 for(const expected of ["Installed: 1.0.4","Installed: 1.0.3","Installed: 1.1.10+8","homebrew-formula","uv-tool","manual-app","Owner-packaged stable: 1.0.3","Upstream update available","Update method not implemented","Refresh installed copies"])assert.ok(html.includes(expected),expected);
 assert.doesNotMatch(html,/engine unsupported|Preview owner update/u);
});


test("official integrity renders the published SHA512 algorithm and full digest", () => {
 const sha512 = "a".repeat(128);
 const row = {id:"lmstudio-llmster",name:"LM Studio/llmster",management:"managed",state:"checked",channel:"stable",externalPaths:[],resolvedRevision:{tag:"0.1.0-2",commit:`sha512-${sha512}`,artifact:{url:"https://llmster.lmstudio.ai/download/release",sha512}}};
 const html=renderToStaticMarkup(<ManagedEngineUpdates controller={{api:{},status:{engines:[],updates:{revision:1,checking:false,rows:[row]}}} as never} onPreview={()=>{}}/>);
 assert.ok(html.includes(`Official artifact SHA-512: ${sha512}`));
 assert.doesNotMatch(html,/Official artifact SHA-256/u);
});
