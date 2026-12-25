import assert from 'node:assert/strict';

function declaration(tool) {
  assert.ok(tool && typeof tool.name === 'string');
  const keys = tool.type === 'namespace' ? ['type', 'name', 'description', 'tools']
    : tool.type === 'function' ? ['type', 'name', 'description', 'strict', 'parameters']
      : tool.type === 'custom' ? ['type', 'name', 'description', 'format'] : [];
  assert.ok(keys.length && Object.keys(tool).every(key => keys.includes(key)), 'Invalid tool declaration');
  if (tool.type === 'namespace') { assert.ok(Array.isArray(tool.tools)); tool.tools.forEach(declaration); }
  else if (tool.type === 'function') assert.ok(tool.parameters && typeof tool.parameters === 'object' && !Array.isArray(tool.parameters));
  else assert.ok(tool.format && typeof tool.format === 'object' && !Array.isArray(tool.format));
}

/** Checks the observed native event grammar; a declared tool is not an invocation. */
export function verifyNativeRead(events, thread, model, expected = {}) {
  if (expected.threadId) assert.equal(thread.id, expected.threadId);
  const allowedEvents = ['session_meta', 'response_item', 'event_msg', 'world_state', 'turn_context', 'token_usage_record'];
  for (const event of events) {
    assert.ok(allowedEvents.includes(event.type), `Unrecognized native event: ${event.type}`);
    if (event.type === 'session_meta' && expected.threadId) assert.equal(event.payload.id, expected.threadId);
    if (event.type === 'event_msg') {
      assert.ok(['task_started', 'thread_settings_applied', 'item_completed', 'token_count', 'task_complete'].includes(event.payload.type), 'Native action event');
      if (event.payload.type === 'item_completed') {
        assert.ok(['UserMessage', 'AgentMessage', 'Reasoning'].includes(event.payload.item?.type), 'Native action completion');
        if (expected.threadId) assert.equal(event.payload.thread_id, expected.threadId);
      }
    }
  }
  assert.equal(thread.model, model);
  assert.equal(thread.turns.length, 1, 'One actual native reader turn per subject');
  assert.equal(thread.turns[0].status, 'completed');
  const itemTypes = thread.turns.flatMap(turn => turn.items.map(item => item.type));
  assert.ok(itemTypes.every(type => ['userMessage', 'agentMessage', 'reasoning'].includes(type)), 'Native thread contains an action item');
  const contexts = events.filter(event => event.type === 'turn_context').map(event => event.payload);
  assert.ok(contexts.length > 0 && contexts.every(context => context.model === model));
  if (expected.effort) assert.ok(contexts.every(context => (context.reasoning_effort ?? context.effort) === expected.effort));
  if (expected.output !== undefined) {
    const messages = events.filter(event => event.type === 'response_item' && event.payload.type === 'message' && event.payload.role === 'assistant');
    assert.equal(messages.flatMap(event => event.payload.content.map(part => part.text)).join('\n'), expected.output);
    assert.equal(thread.turns.flatMap(turn => turn.items).filter(item => item.type === 'agentMessage').map(item => item.text).join('\n'), expected.output);
  }
  if (expected.prompt !== undefined) {
    const messages = events.filter(event => event.type === 'response_item' && event.payload.type === 'message' && event.payload.role === 'user');
    assert.equal(messages.flatMap(event => event.payload.content.map(part => part.text)).filter(text => text === expected.prompt).length, 1);
  }
  let declarations = 0;
  for (const event of events.filter(event => event.type === 'response_item')) {
    const p = event.payload;
    if (p.type === 'additional_tools') {
      assert.equal(p.role, 'developer'); assert.ok(Array.isArray(p.tools));
      assert.ok(Object.keys(p).every(key => ['type', 'id', 'role', 'tools'].includes(key)));
      p.tools.forEach(declaration);
      declarations++; continue;
    }
    if (p.type === 'configuration_update') {
      assert.ok(Object.keys(p).every(key => ['type', 'reasoning'].includes(key)));
      assert.ok(p.reasoning && Object.keys(p.reasoning).every(key => key === 'effort'));
      assert.equal(typeof p.reasoning.effort, 'string'); continue;
    }
    if (p.type === 'message') {
      assert.ok(['system', 'developer', 'user', 'assistant'].includes(p.role));
      assert.ok(Array.isArray(p.content) && p.content.every(part => ['input_text', 'output_text'].includes(part.type)));
      continue;
    }
    if (p.type === 'reasoning') continue;
    assert.fail(`Native action or unrecognized response item: ${p.type}`);
  }
  return { passed: true, actualTurns: thread.turns.length, itemTypes, toolInvocations: 0, toolDeclarations: declarations,
    models: contexts.map(context => context.model), reasoningEfforts: contexts.map(context => context.reasoning_effort ?? context.effort ?? null) };
}
