import assert from 'node:assert/strict';
import test from 'node:test';
import {parseEditFlow, editFlowStepSchema, buildEditFlowPrompt} from '../src/editorEditFlow.js';
const parse = (edit: unknown, kind = 'edit') => parseEditFlow(JSON.stringify({intent:'Finish rename',steps:[{title:'Update caller',path:'src/api.ts',kind,edit}]}))!.steps[0]!;
test('anchored replacements preserve whitespace and support deletion', () => {
 const edit = {original:'  old();\r\n  oldAgain();\r\n',replacement:'  next();\n'};
 assert.deepEqual(parse(edit).edit,{original:'  old();\n  oldAgain();\n',replacement:edit.replacement});
 assert.deepEqual(parse({original:'old',replacement:''}).edit,{original:'old',replacement:''});
 assert.equal(editFlowStepSchema.safeParse(parse(edit)).success,true);
 assert.match(buildEditFlowPrompt({files:[],dependents:[]}),/exact current snippet/);
});
test('invalid or oversized anchors never become truncated patches', () => {
 for (const edit of [null,{original:'',replacement:'new'},{original:'a'.repeat(2001),replacement:'new'},{original:'a',replacement:'b'.repeat(2001)},{original:'a\n'.repeat(61),replacement:'b'},{original:'a\0',replacement:'b'},{original:'a',replacement:12}]) assert.equal(parse(edit).edit,undefined);
 assert.equal(parse({original:'a',replacement:'b'},'build').edit,undefined);
});
