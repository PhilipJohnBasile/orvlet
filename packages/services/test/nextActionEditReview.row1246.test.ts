import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {createEditorCompletionService} from '../src/editor-completions/editorCompletionService.js';
test('one production synthesis request returns a validated anchored edit from a real project', async () => {
 const root=await mkdtemp('/tmp/orvlet-group13-edit-review-');
 await writeFile(`${root}/api.ts`,'old();\n');
 let calls=0;
 const service=createEditorCompletionService({currentModel:async()=>({providerId:'local',modelId:'coder'}),describeProvider:()=>({providerId:'local',name:'Local',apiType:'openai-chat-completions',baseUrl:null,local:true,keyless:true,privacyFilter:false,engine:false}),generateText:async(request)=>{calls++;assert.match(request.prompt,/exact current snippet/);return {text:JSON.stringify({intent:'Finish rename',steps:[{title:'Update call',kind:'edit',path:'api.ts',edit:{original:'old();',replacement:'next();\nnextAgain();'}}]})};}});
 try {
  const result=await service.synthesizeEditFlow({requestId:'edit-review',workspacePath:root,files:[{path:'api.ts',diff:'-before();\n+old();'}],dependents:[]});
  assert.equal(result.status,'ok');
  if(result.status==='ok') assert.deepEqual(result.steps[0]?.edit,{original:'old();',replacement:'next();\nnextAgain();'});
  assert.equal(calls,1);
 } finally {await rm(root,{recursive:true,force:true});}
});
