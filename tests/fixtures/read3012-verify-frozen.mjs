import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { verifyNativeRead } from './read3012-native-proof.mjs';
const root = process.env.ORVLET_TEST_OUT_DIR;
assert.ok(root);
const freeze = JSON.parse(await readFile(`${root}/OUTPUTS-FROZEN.json`, 'utf8'));
const inputs = JSON.parse(await readFile(`${root}/inputs-frozen.json`, 'utf8'));
const receipt = JSON.parse(await readFile(`${root}/receipt.json`, 'utf8'));
const sha = data => createHash('sha256').update(data).digest('hex');
const subjects = [];
assert.equal(new Set(freeze.subjects.map(subject => subject.nativeThreadId)).size, freeze.subjects.length);
for (const subject of freeze.subjects) {
  const raw = await readFile(`${root}/read-${subject.subject}-native-events.jsonl`);
  const output = await readFile(`${root}/read-${subject.subject}-output.txt`);
  assert.equal(sha(raw), subject.nativeEventsHash); assert.equal(sha(output), subject.outputHash);
  const events = raw.toString().trim().split('\n').map(line => JSON.parse(line));
  const thread = JSON.parse(await readFile(`${root}/read-${subject.subject}-native-thread-read.json`, 'utf8')).result.thread;
  const proof = verifyNativeRead(events, thread, receipt.model, { threadId: subject.nativeThreadId, effort: 'low' });
  const recorded = receipt.subjects.find(row => row.subject === subject.subject);
  assert.equal(recorded.taskId, subject.taskId); assert.equal(recorded.nativeThreadId, subject.nativeThreadId);
  assert.equal(recorded.binding.acpSessionId, subject.nativeThreadId);
  const app = JSON.parse(await readFile(`${root}/read-${subject.subject}-app-records.json`, 'utf8'));
  assert.ok(app.sessions.some(row => row.id === subject.taskId));
  const binding = app.entries.filter(row => row.session_id === subject.taskId && row.type === 'external_agent').map(row => JSON.parse(row.data)).at(-1);
  assert.equal(binding.acpSessionId, subject.nativeThreadId);
  const assistant = events.filter(event => event.type === 'response_item' && event.payload.type === 'message' && event.payload.role === 'assistant').flatMap(event => event.payload.content.map(part => part.text)).join('\n');
  assert.equal(assistant, output.toString(), 'Frozen output must equal native assistant output');
  assert.equal(thread.turns.flatMap(turn => turn.items).filter(item => item.type === 'agentMessage').map(item => item.text).join('\n'), output.toString());
  const prompt = await readFile(`${root}/read-${subject.subject}-input.txt`, 'utf8');
  assert.equal(sha(prompt), inputs.prompts.find(input => input.subject === subject.subject).sha256);
  assert.ok(prompt.endsWith('\n'));
  const sent = prompt.slice(0, -1); // The normal composer removes the final LF; all other bytes must agree.
  const messages = events.filter(event => event.type === 'response_item' && event.payload.type === 'message');
  const userText = messages.filter(event => event.payload.role === 'user').flatMap(event => event.payload.content.map(part => part.text));
  assert.equal(userText.filter(text => text === sent).length, 1);
  const outside = messages.filter(event => ['system', 'developer', 'user'].includes(event.payload.role)).flatMap(event => event.payload.content.map(part => part.text === sent ? '' : part.text));
  const specific = outside.flatMap((text, index) => /copyMass|copy-lm|copyChannel|measured copying|induction head/i.test(text) ? [index] : []);
  assert.deepEqual(specific, [], 'No known task-specific marker may occur outside the frozen subject input');
  subjects.push({ subject: subject.subject, ...proof, inputNormalization: 'Normal composer removes exactly final LF; every other byte equals frozen input',
    rawPromptHash: sha(prompt), sentPromptHash: sha(sent), promptAppearsOnce: true, answerSpecificMarkersOutsidePrompt: specific });
  await writeFile(`${root}/read-${subject.subject}-instructions-and-context-verified-v2.json`, JSON.stringify(events.filter(event => event.type === 'session_meta' || event.type === 'turn_context' || event.type === 'response_item' && event.payload.type === 'message' && ['system', 'developer', 'user'].includes(event.payload.role)), null, 2));
}
await writeFile(`${root}/verified-native-execution-v2.json`, JSON.stringify({ originalReceiptPassed: receipt.passed, originalReceiptRetained: true,
  correction: 'Developer additional_tools declaration and reasoning configuration are not invocations; action and unknown types refuse. No model rerun.',
  outputFreezeBeforeScoring: freeze.frozenAt, subjects }, null, 2));
console.log(JSON.stringify(subjects));
