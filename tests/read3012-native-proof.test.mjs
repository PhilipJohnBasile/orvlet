import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyNativeRead } from './fixtures/read3012-native-proof.mjs';
const thread = { model: 'reader', turns: [{ status: 'completed', items: [{ type: 'userMessage' }, { type: 'agentMessage' }] }] };
const base = [{ type: 'turn_context', payload: { model: 'reader' } },
  { type: 'response_item', payload: { type: 'additional_tools', role: 'developer', id: 'catalog', tools: [{ type: 'function', name: 'declared_tool', parameters: { type: 'object' } }] } },
  { type: 'response_item', payload: { type: 'configuration_update', reasoning: { effort: 'low' } } }];
test('native declaration is not an invocation; actual call and future item types refuse', () => {
  assert.equal(verifyNativeRead(base, thread, 'reader').toolInvocations, 0);
  assert.throws(() => verifyNativeRead([...base, { type: 'event_msg', payload: { type: 'exec_command_begin' } }], thread, 'reader'), /Native action event/u);
  assert.throws(() => verifyNativeRead([...base, { type: 'unknown_future_event', payload: {} }], thread, 'reader'), /Unrecognized native event/u);
  assert.throws(() => verifyNativeRead(base, { ...thread, id: 'wrong-thread' }, 'reader', { threadId: 'expected-thread' }));
  assert.throws(() => verifyNativeRead(base, thread, 'reader', { output: 'forged-output' }));
  assert.throws(() => verifyNativeRead(base, thread, 'reader', { prompt: 'forged-input' }));
  for (const type of ['function_call', 'function_call_output', 'custom_tool_call', 'web_search_call', 'unknown_future_action']) {
    assert.throws(() => verifyNativeRead([...base, { type: 'response_item', payload: { type } }], thread, 'reader'), /Native action/u);
  }
  assert.throws(() => verifyNativeRead(base, { ...thread, turns: [{ status: 'completed', items: [{ type: 'commandExecution' }] }] }, 'reader'));
  assert.throws(() => verifyNativeRead([...base, { type: 'response_item', payload: { type: 'additional_tools', role: 'assistant', tools: [] } }], thread, 'reader'));
});
