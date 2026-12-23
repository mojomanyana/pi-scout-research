import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createRequest } from '../lib/worker-protocol.mjs';
import { createDockerRunner } from '../lib/docker-worker.mjs';
import { prepareWorker } from '../lib/worker-setup.mjs';
import { failureReceipt } from '../lib/worker-failure.mjs';

const model = { provider: 'fixture', id: 'inventory', name: 'inventory', input: ['text'], reasoning: false,
  contextWindow: 32000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const request = () => createRequest({ model, mode: 'offline', question: 'How many bins are in stock?',
  scope: 'The supplied inventory only' });

test('the shipped image gates its real entry point under the restricted user after copying the payload', async () => {
  const dockerfile = await readFile(new URL('../Dockerfile', import.meta.url), 'utf8');
  const gate = 'RUN --network=none node /opt/scout/worker/index.mjs --check-startup';
  const commands = dockerfile.split(/\r?\n/).filter(line => line && !line.startsWith('#'));
  const i = commands.indexOf(gate);
  assert.ok(i > commands.findLastIndex(line => line.startsWith('COPY ')));
  assert.deepEqual(commands.slice(i - 2), [
    'USER 1000:1000', 'WORKDIR /workspace', gate,
    'ENTRYPOINT ["node", "/opt/scout/worker/index.mjs"]', 'CMD []',
  ]);
});

async function prepare(image) {
  assert.match(image, /^sha256:[0-9a-f]{64}$/);
  const selected = await prepareWorker({ env: { ...process.env, PI_SCOUT_WORKER_IMAGE: image, PI_SCOUT_WORKER_MODE: 'offline' } });
  assert.equal(selected.image, image);
  assert.equal(selected.mode, 'offline');
  return selected;
}
const image = process.env.SCOUT_TEST_WORKER_IMAGE;
test('an offline worker completes a scripted handoff and is removed without a host mount or provider',
  { skip: !image && 'Requires a disposable local test image', timeout: 50000 }, async () => {
    let calls = 0;
    const stages = [];
    const { runtime, result } = await createDockerRunner()({
      ...await prepare(image), request: request(), onProgress: e => stages.push(e.stage),
      onModelRequest: async () => {
        const first = ++calls === 1;
        assert.ok(calls <= 2);
        return { role: 'assistant', provider: model.provider, model: model.id, api: 'scout-host-bridge', timestamp: Date.now(),
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...model.cost, total: 0 } },
          stopReason: first ? 'toolUse' : 'stop',
          content: first ? [{ type: 'toolCall', id: 'brief-1', name: 'research_brief', arguments: {
            questions: [], doneWhen: 'Report the count.', findings: [], gaps: ['No inventory rows provided.'],
          } }] : [{ type: 'text', text: 'There are no inventory rows to count.' }] };
      },
    });
    assert.equal(calls, 2);
    assert.deepEqual(stages.slice(0, 3), ['starting', 'researching', 'saving']);
    assert.equal(result.status, 'incomplete');
    assert.ok(result.brief.gaps.includes('No inventory rows provided.'));
    assert.equal(runtime.cleanup.confirmed, true);
    assert.equal(runtime.mode, 'offline');
    assert.equal(runtime.transport.modelRequests, 2);
    assert.ok(runtime.transport.frames >= 5);
  });

const incompatible = process.env.SCOUT_TEST_INACCESSIBLE_IMAGE;
test('a known inaccessible entry point fails before any callback and is removed',
  { skip: !incompatible && 'Requires an explicit local negative control', timeout: 45000 }, async () => {
    let calls = 0;
    await assert.rejects(createDockerRunner()({
      ...await prepare(incompatible), request: request(), onModelRequest: async () => { calls++; },
    }), error => {
      const receipt = failureReceipt(error);
      assert.equal(receipt.code, 'WORKER_STARTUP');
      assert.equal(receipt.transport.frames, 0);
      assert.equal(receipt.transport.modelRequests, 0);
      assert.equal(receipt.cleanup, 'confirmed');
      return true;
    });
    assert.equal(calls, 0);
  });
