import assert from 'node:assert/strict';
import test from 'node:test';
import { createDockerRunner } from '../lib/docker-worker.mjs';
import { createRequest } from '../lib/worker-protocol.mjs';

const image = process.env.SCOUT_TEST_WORKER_IMAGE;

test('supplied-page worker exposes fetch, then brief submission and repair, then preserves an incomplete brief without unused prose', {
  skip: image ? false : 'Set SCOUT_TEST_WORKER_IMAGE to the immutable candidate Docker image.',
  timeout: 45000,
}, async () => {
  const model = { provider: 'fixture', id: 'local', name: 'local', input: ['text'], reasoning: false,
    contextWindow: 32000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  // A known version mismatch is handled before fetching. This test needs no public source or model server.
  const request = createRequest({ model, mode: 'public', question: 'What does v2.0.0 support?', scope: 'One manual',
    sourceUrls: ['https://docs.example/v1.0.0/manual'] });
  const visible = [];
  const steps = [
    ['research_supplied', {}],
    ['research_brief', { questions: [], doneWhen: 'Explain support.', findings: [{ claim: 'Unproven',
      status: 'supported', reason: 'No evidence.', citations: [] }], gaps: [] }],
    ['research_brief', { questions: [], doneWhen: 'Explain support.', findings: [], gaps: ['No applicable source.'] }],
  ];
  const { result } = await createDockerRunner()({ image, request, onModelRequest: async context => {
    // Pi 1.6 uses native system messages for catalog changes.
    const tools = new Set(context.tools?.map(t => t.name));
    for (const msg of context.messages.filter(m => m.role === 'system')) {
      for (const tool of msg.toolsRemoved ?? []) tools.delete(tool.name);
      for (const tool of msg.toolsAdded ?? []) tools.add(tool.name);
    }
    const index = visible.length;
    visible.push([...tools].sort());
    assert.ok(index <= steps.length);
    const step = steps[index];
    return { role: 'assistant', provider: model.provider, model: model.id, api: 'scout-host-bridge', timestamp: Date.now(),
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...model.cost, total: 0 } },
      stopReason: step ? 'toolUse' : 'stop',
      content: step ? [{ type: 'toolCall', id: 'call-' + index, name: step[0], arguments: step[1] }]
        : [{ type: 'text', text: 'The supplied manual does not cover this release.' }] };
  } });
  assert.deepEqual(visible, [['research_supplied'], ['research_brief'], ['research_brief']]);
  assert.equal(result.usage.modelCalls, 3);
  assert.ok(result.brief.gaps.some(g => g.includes('No applicable source.')));
  assert.match(result.answer, /incomplete/i);
  assert.equal(result.status, 'incomplete');
  assert.equal(result.brief.findings.length, 0);
  assert.equal(result.brief.scope, request.scope);
});
