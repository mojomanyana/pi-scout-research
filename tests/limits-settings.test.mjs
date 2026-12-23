import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { configuredResearchLimits, researchQueue, researchLimits, providerMeter } from '../extension/research-control.mjs';
import { saveScoutModelDefault } from '../lib/ecosystem-config.mjs';

async function profile(t) {
  const dir = await mkdtemp(join(tmpdir(), 'scout-limits-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { env: { PI_CODING_AGENT_DIR: dir }, save: value =>
    writeFile(join(dir, 'ecosystem.json'), typeof value === 'string' ? value : JSON.stringify(value)) };
}

test('limits use profile, then environment, then per-field defaults and keep explicit zero', async t => {
  const { env, save } = await profile(t);
  assert.deepEqual(configuredResearchLimits(env), { searches: 8, calls: 24, tokens: 240000 });
  Object.assign(env, { PI_SCOUT_MAX_SEARCHES: '1', PI_SCOUT_MAX_CALLS: '2', PI_SCOUT_MAX_TOKENS: '9000' });
  assert.deepEqual(configuredResearchLimits(env), { searches: 1, calls: 2, tokens: 9000 });
  await save({ scout: { maxSearches: 3, maxTokens: 0 }, maxCalls: 99 });
  saveScoutModelDefault('session', env);
  assert.deepEqual(configuredResearchLimits(env), { searches: 3, calls: 2, tokens: 0 });
  await save({ scout: { maxCalls: 0 } });
  assert.deepEqual(configuredResearchLimits(env), { searches: 1, calls: 0, tokens: 9000 });
});

test('malformed profile, sections and limits fail before a search can start', async t => {
  const { env, save } = await profile(t);
  for (const value of ['{', [], null, { scout: [] }, { scout: false }]) {
    await save(value);
    assert.throws(() => configuredResearchLimits(env), /ecosystem.json/);
  }
  for (const name of ['maxSearches', 'maxCalls', 'maxTokens']) {
    for (const value of ['8', -1, 1.25, null, true, 2 ** 53]) {
      await save({ scout: { [name]: value } });
      assert.throws(() => configuredResearchLimits(env), new RegExp('scout\\.' + name));
    }
  }
});

test('the budget is fixed through steering, then reread for a new settled request', async t => {
  const { env, save } = await profile(t);
  const pi = new EventEmitter(), schedule = researchQueue(pi, configuredResearchLimits);
  let id = 1, launched = 0;
  const ctx = { cwd: 'fixture', sessionManager: {
    getBranch: () => [{ type: 'message', id: String(id), message: { role: 'user' } }]
  }};
  const owner = { generation: 1, sessionId: 'unit', current: () => true };
  const send = () => schedule({ env, ctx, owner, args: { question: String(id), scope: 'example' } }, async () => {
    launched++;
    return { content: [], details: {} };
  });
  await save({ scout: { maxSearches: 1 } });
  pi.emit('agent_start');
  const first = await send();
  // A client can edit its own receipt. Only Scout owns the next admission.
  first.details.researchBudget.limits.searches = 10;
  await save({ scout: { maxSearches: 3 } });
  id++;
  assert.equal((await send()).details.stopped, 'searches');
  pi.emit('agent_settled');
  id++;
  pi.emit('agent_start');
  assert.equal((await send()).details.researchBudget.limits.searches, 3);
  pi.emit('agent_settled');
  for (const [field, expected] of [['maxSearches','searches'], ['maxCalls','calls'], ['maxTokens','tokens']]) {
    id++;
    await save({ scout: { [field]: 0 } });
    assert.equal((await send()).details.stopped, expected);
  }
  assert.equal(launched, 2);
});

test('the new default admits a larger request and still checks the next reservation', async () => {
  const state = { searches: 2, calls: 15, tokens: 182000 };
  const meter = providerMeter(state, researchLimits({}));
  const request = { context: { messages: ['x'.repeat(90000)] }, model: { maxTokens: 12000 } };
  let calls = 0;
  const run = async () => { calls++; return { usage: { input: 32000, output: 2000, totalTokens: 34000 } }; };
  await meter.invoke(run, request);
  await assert.rejects(meter.invoke(run, request), /tokens/);
  assert.equal(calls, 1);
  assert.equal(state.calls, 16);
  assert.equal(state.tokens, 216000);
});
