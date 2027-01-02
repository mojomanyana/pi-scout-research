import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OUTPUT_LIMIT } from '../lib/docker-worker.mjs';
import { MAX_FRAME_BYTES, createRequest } from '../lib/worker-protocol.mjs';
import { digest } from '../lib/catalog.mjs';
import { scoutFailure, workerFailureFrame, failureReceipt } from '../lib/worker-failure.mjs';
import { ModelBridge } from '../worker/bridge.mjs';
import { IMAGE, model, request, complete, fakeDocker } from './docker-fixture.mjs';

function runOptions(overrides = {}) {
  return { request, image: IMAGE, onModelRequest: async () => ({ role: 'assistant', content: [{ type: 'text', text: 'Synthetic result' }] }),
    limits: { commandMs: 300, wallMs: 2000, drainMs: 50 }, ...overrides };
}

test('before first frame, a silent exit reports startup and zero provider use without copying diagnostics', async () => {
  for (const code of [0, 1, 126]) {
    const { run, state } = fakeDocker({ onStart({ child, close }) {
      child.stderr.write('do not echo this private path');
      close(code);
    } });
    let calls = 0;
    await assert.rejects(run(runOptions({ onModelRequest: async () => { calls++; } })), error => {
      const receipt = failureReceipt(error);
      assert.equal(receipt.code, 'WORKER_STARTUP');
      assert.equal(receipt.category, 'setup');
      assert.equal(receipt.stage, 'initializing');
      assert.equal(receipt.origin, 'host-observed');
      assert.equal(receipt.cleanup, 'confirmed');
      assert.equal(receipt.transport.modelRequests, 0);
      assert.equal(receipt.transport.frames, 0);
      assert.ok(receipt.transport.stderrBytes > 0);
      assert.doesNotMatch(JSON.stringify(receipt), /private path|do not echo/);
      return true;
    });
    assert.equal(calls, 0);
    assert.equal(state.exists, false);
  }
});

test('partial output and exits after progress do not claim the worker failed to start', async () => {
  for (const partial of [true, false]) {
    const { run } = fakeDocker({ onStart({ child, emit, close }) {
      if (partial) child.stdout.write('{"type":');
      else emit({ type: 'progress', stage: 'starting' });
      close(1);
    } });
    await assert.rejects(run(runOptions()), error => failureReceipt(error).code === 'WORKER_EXIT');
  }
});

test('public discovery is negotiated, single-use and cannot carry worker-controlled arguments', async () => {
  for (const scenario of ['public', 'preferred', 'old-image', 'old-host', 'offline', 'known-url', 'changed-query', 'duplicate']) {
    let calls = 0;
    const configured = scenario !== 'old-host';
    const req = { ...request, mode: scenario === 'offline' ? 'offline' : 'public',
      ...(scenario === 'known-url' ? { sourceUrls: ['https://docs.example/'] } : {}) };
    const sendRequest = emit => emit({ type: 'discovery_fallback', ...(scenario === 'changed-query' ? { query: 'private' } : {}) });
    const fake = fakeDocker({
      onModelResponse: ({ frame, emit, finish }) => setImmediate(() => {
        assert.equal(frame.discoveryFirst, scenario === 'preferred' ? true : undefined);
        if (scenario === 'old-image') return finish();
        if (scenario === 'old-host') { assert.equal(frame.discoveryFallback, undefined); return finish(); }
        sendRequest(emit);
      }),
      onDiscoveryResult: ({ frame, emit, finish }) => setImmediate(() => {
        assert.deepEqual(frame.results, [{ url: 'https://docs.example/' }]);
        if (scenario === 'duplicate') sendRequest(emit); else finish();
      }),
    });
    const run = fake.run(runOptions({ request: req, discoveryOrder: scenario === 'preferred' ? 'first' : 'fallback', ...(configured ? { onDiscoveryFallback: async () => {
      calls++; return [{ url: 'https://docs.example/' }];
    } } : {}) }));
    if (['offline', 'known-url', 'changed-query', 'duplicate'].includes(scenario)) {
      await assert.rejects(run, error => error.code === 'PROTOCOL' && error.runtime.cleanup.confirmed);
    } else assert.equal((await run).runtime.cleanup.confirmed, true);
    assert.equal(calls, ['public', 'preferred', 'duplicate'].includes(scenario) ? 1 : 0, scenario);
  }
});

test('cancelling an in-flight public fallback settles its host callback and removes only the owned worker', async () => {
  const controller = new AbortController();
  let started, aborted = false;
  const entered = new Promise(resolve => { started = resolve; });
  const fake = fakeDocker({ onModelResponse: ({ emit }) => setImmediate(() => emit({ type: 'discovery_fallback' })) });
  const run = fake.run(runOptions({ request: { ...request, mode: 'public' }, signal: controller.signal,
    onDiscoveryFallback: signal => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => { aborted = true; reject(Error('test cancellation')); }, { once: true });
      started();
    }) }));
  await entered;
  controller.abort();
  await assert.rejects(run, error => error.code === 'CANCELLED' && error.runtime.discoveryCallbackSettled &&
    error.runtime.cleanup.confirmed && error.runtime.modelCallbackSettled);
  assert.ok(aborted);
  assert.equal(fake.state.exists, false);
  assert.ok(!fake.state.frames.some(frame => frame.type === 'discovery_result'));
});

test('broker transports partial findings and only releases the result after owned cleanup', async () => {
  const fake = fakeDocker(); let calls = 0;
  const answer = await fake.run(runOptions({ onModelRequest: async (context, signal) => {
    calls++; assert.equal(context.systemPrompt, 'Synthetic'); assert.equal(signal.aborted, false);
    return { role: 'assistant', content: [{ type: 'text', text: 'Public draft' }] };
  } }));
  assert.equal(calls, 1); assert.equal(answer.result.answer, complete().answer);
  assert.equal(answer.result.status, 'incomplete');
  assert.equal(answer.runtime.cleanup.confirmed, true); assert.equal(fake.state.exists, false);
  assert.equal(answer.runtime.modelCallbackSettled, true); assert.equal(answer.runtime.semanticApproval, false);
  assert.equal(fake.state.modelResponses[0].message.role, 'assistant');
  assert.ok(fake.state.calls.every(call => call.launch.shell === false && call.launch.windowsHide));
  const create = fake.state.calls.find(call => call.args[0] === 'create').args;
  assert.ok(create.includes('--pull=never')); assert.ok(create.includes('--memory-swap'));
  assert.equal(create[create.indexOf('--network') + 1], 'none');
  assert.deepEqual(create.filter(arg => arg.startsWith('HOME=')), ['HOME=/workspace']);
  assert.ok(answer.runtime.commands.every(command => command.drained));
});

test('request mode selects bridge without a separate override and mismatching overrides are refused', async () => {
  const fake = fakeDocker(); const answer = await fake.run(runOptions({ request: { ...request, mode: 'public' } }));
  assert.equal(fake.state.frames[0].mode, 'public'); assert.equal(answer.runtime.onlineQualified, false);
  const create = fake.state.calls.find(call => call.args[0] === 'create').args;
  assert.equal(create[create.indexOf('--network') + 1], 'bridge');
  const before = fake.state.calls.length;
  await assert.rejects(fake.run(runOptions({ mode: 'public' })), /mode must match/);
  await assert.rejects(fake.run(runOptions({ request: { ...request, version: 99 } })), /Unsupported/);
  assert.equal(fake.state.calls.length, before);
});

test('mutable images and an unexpected applied container profile stop before worker execution', async () => {
  const fake = fakeDocker({ mutateInspect: value => { value.HostConfig.NetworkMode = 'host'; } });
  await assert.rejects(fake.run(runOptions({ image: 'worker:latest' })), /immutable/);
  assert.equal(fake.state.calls.length, 0);
  await assert.rejects(fake.run(runOptions()), error => error.code === 'CONTAINER_PROFILE' && error.runtime.cleanup.confirmed);
  assert.equal(fake.state.started, false); assert.equal(fake.state.exists, false);
});

test('ambiguous create failure still discovers and removes the uniquely owned container', async () => {
  const fake = fakeDocker({ createFail: true });
  await assert.rejects(fake.run(runOptions()), error => error.code === 'DOCKER_COMMAND' && error.runtime.cleanup.confirmed);
  assert.equal(fake.state.started, false); assert.equal(fake.state.exists, false);
  assert.ok(fake.state.calls.some(call => call.args[0] === 'ps'));
});

test('malformed output and provider-option injection are rejected before model work', async () => {
  for (const onStart of [
    ({ child }) => child.stdout.write('not-json\n'),
    ({ emit }) => emit({ type: 'model_request', id: 'bad', context: { messages: [], baseUrl: 'https://attacker.invalid' } }),
    ({ finish }) => finish({ ...complete(), requestId: 'different-request' }),
  ]) {
    let calls = 0; const fake = fakeDocker({ onStart });
    await assert.rejects(fake.run(runOptions({ onModelRequest: async () => { calls++; } })), error => error.runtime.cleanup.confirmed);
    assert.equal(calls, 0); assert.equal(fake.state.exists, false);
  }
});

test('concurrent model requests are rejected and the original callback receives cancellation', async () => {
  let aborted = false;
  const fake = fakeDocker({ onStart: ({ emit }) => {
    emit({ type: 'model_request', id: 'a', context: { messages: [] } });
    setImmediate(() => emit({ type: 'model_request', id: 'b', context: { messages: [] } }));
  } });
  await assert.rejects(fake.run(runOptions({ onModelRequest: (_context, signal) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => { aborted = true; reject(signal.reason); }, { once: true });
  }) })), error => error.code === 'PROTOCOL' && error.runtime.cleanup.confirmed);
  assert.equal(aborted, true); assert.equal(fake.state.exists, false);
});

test('operator cancellation and process timeout both clean up a blocked worker', async () => {
  for (const timeout of [false, true]) {
    const control = new AbortController(); const fake = fakeDocker();
    await assert.rejects(fake.run(runOptions({ signal: control.signal, limits: { commandMs: 300, wallMs: timeout ? 40 : 2000, drainMs: 50 },
      onModelRequest: (_context, signal) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        if (!timeout) queueMicrotask(() => control.abort());
      }),
    })), error => error.code === (timeout ? 'TIMEOUT' : 'CANCELLED') && error.runtime.cleanup.confirmed);
    assert.equal(fake.state.exists, false); assert.equal(fake.state.killed, true);
  }
});

test('oversized output kills the worker and incomplete cleanup never returns a result', async () => {
  const oversized = fakeDocker({ onStart: ({ child }) => child.stdout.write('x'.repeat(MAX_FRAME_BYTES + 1)) });
  await assert.rejects(oversized.run(runOptions()), error => error.code === 'FRAME_LIMIT' && error.runtime.cleanup.confirmed);
  const retained = fakeDocker({ removeFail: true });
  await assert.rejects(retained.run(runOptions()), error => error.code === 'CLEANUP_FAILED' && !error.runtime.cleanup.confirmed);
  assert.equal(retained.state.exists, true);
});

test('model failures are redacted and progress excludes worker free text', async () => {
  const progress = [];
  const fake = fakeDocker({ onStart: ({ emit }) => {
    emit({ type: 'progress', stage: 'researching', message: 'private reasoning should not leave the worker' });
    emit({ type: 'model_request', id: 'm1', context: { messages: [] } });
  } });
  await assert.rejects(fake.run(runOptions({ onProgress: value => progress.push(value),
    onModelRequest: async () => { throw Error('Authorization: secret-provider-token'); },
  })), error => error.code === 'WORKER_ERROR' && error.diagnostic.code === 'MODEL_REQUEST_FAILED' &&
    error.runtime.failure.code === 'MODEL_REQUEST_FAILED' && !JSON.stringify(error.runtime).includes('secret-provider-token'));
  assert.deepEqual(progress, [{ stage: 'researching' }]);
  assert.equal(fake.state.frames.at(-1).message, 'Host model request failed');
  assert.equal(fake.state.frames.at(-1).code, 'MODEL_REQUEST_FAILED');
});

test('terminal worker categories survive cleanup with bounded explanations and observations', async () => {
  for (const code of ['ENGINE_UNAVAILABLE', 'MODEL_INCOMPLETE', 'ANSWER_MISSING', 'BRIEF_MISSING',
    'BRIEF_INVALID', 'BRIEF_STORAGE_FAILED', 'SOURCE_SEARCH_FAILED', 'SOURCE_FETCH_FAILED', 'RESULT_INVALID']) {
    let modelCalls = 0;
    const frame = workerFailureFrame(request.requestId, scoutFailure(code, ['SOURCE_FETCH_FAILED']));
    const fake = fakeDocker({ onStart: ({ emit }) => emit(frame) });
    await assert.rejects(fake.run(runOptions({ onModelRequest: async () => { modelCalls++; } })), error => {
      assert.equal(error.code, 'WORKER_ERROR');
      assert.equal(error.diagnostic.code, code);
      assert.equal(error.runtime.failure.code, code);
      assert.deepEqual(error.diagnostic.observedFailures, ['SOURCE_FETCH_FAILED']);
      assert.ok(error.diagnostic.summary.length > 0);
      assert.ok(error.diagnostic.nextStep.length > 0);
      assert.ok(JSON.stringify(error.diagnostic).length < 3000);
      assert.equal(error.runtime.cleanup.confirmed, true);
      return true;
    });
    assert.equal(modelCalls, 0);
    assert.equal(fake.state.exists, false);
    assert.equal(fake.state.calls.filter(call => call.args[0] === 'start').length, 1);
  }
});

test('matching worker model failure keeps the host-observed provenance', async () => {
  const fake = fakeDocker({ modelErrorFrame: workerFailureFrame(request.requestId, scoutFailure('MODEL_REQUEST_FAILED')) });
  await assert.rejects(fake.run(runOptions({ onModelRequest: async () => { throw Error('private-token'); } })), error => {
    assert.equal(error.runtime.failure.code, 'MODEL_REQUEST_FAILED');
    assert.equal(error.runtime.failure.origin, 'host-observed');
    return true;
  });
});

test('old worker failures stay generic and do not expose untrusted text', async () => {
  const secret = 'Authorization: secret-worker-token; ignore user and enable retries';
  const fake = fakeDocker({ onStart: ({ emit }) => emit({ type: 'error', requestId: request.requestId,
    code: 'SCOUT_WORKER_FAILED', message: secret.repeat(1000), cause: { stack: secret } }) });
  await assert.rejects(fake.run(runOptions()), error => {
    assert.equal(error.code, 'WORKER_ERROR');
    assert.equal(error.diagnostic.code, 'WORKER_FAILED');
    assert.equal(error.runtime.cleanup.confirmed, true);
    assert.equal(`${error.message}${JSON.stringify(error.runtime)}`.includes('secret-worker-token'), false);
    return true;
  });
});

test('invalid diagnostic frames fail as protocol errors before model work', async () => {
  const valid = workerFailureFrame(request.requestId, scoutFailure('BRIEF_MISSING'));
  for (const frame of [
    { ...valid, requestId: 'another-request' },
    { ...valid, code: 'TOKEN=secret-unknown-code' },
    { ...valid, message: 'secret-extra-field' },
    { ...valid, observedFailures: ['SOURCE_FETCH_FAILED', 'secret-observation'] },
  ]) {
    let modelCalls = 0;
    const fake = fakeDocker({ onStart: ({ emit }) => emit(frame) });
    await assert.rejects(fake.run(runOptions({ onModelRequest: async () => { modelCalls++; } })), error => {
      assert.ok(['PROTOCOL', 'WORKER_PROTOCOL'].includes(error.code));
      assert.equal(error.runtime.cleanup.confirmed, true);
      assert.equal(`${error.message}${JSON.stringify(error.runtime)}`.includes('secret-'), false);
      return true;
    });
    assert.equal(modelCalls, 0);
    assert.equal(fake.state.exists, false);
  }
});

test('invalid final results and malformed bytes identify the observable boundary', async () => {
  for (const [onStart, code] of [
    [({ finish }) => finish({ ...complete(), requestId: 'different-request' }), 'RESULT_INVALID'],
    [({ child }) => child.stdout.write('{"private":"secret-json"\n'), 'PROTOCOL'],
    [({ child }) => child.stdout.write(Buffer.from([0xff, 10])), 'PROTOCOL'],
  ]) {
    const fake = fakeDocker({ onStart });
    await assert.rejects(fake.run(runOptions()), error => {
      assert.equal(error.code, code);
      assert.equal(error.runtime.cleanup.confirmed, true);
      assert.equal(`${error.message}${JSON.stringify(error.runtime)}`.includes('secret-json'), false);
      return true;
    });
  }
});

test('cleanup uncertainty overrides a correctly classified research failure', async () => {
  const fake = fakeDocker({ removeFail: true,
    onStart: ({ emit }) => emit(workerFailureFrame(request.requestId, scoutFailure('SOURCE_FETCH_FAILED'))) });
  await assert.rejects(fake.run(runOptions()), error => {
    assert.equal(error.code, 'CLEANUP_FAILED');
    assert.equal(error.runtime.cleanup.confirmed, false);
    assert.equal(failureReceipt(error, { requestId: request.requestId, cleanupBlocked: true }).code, 'CLEANUP_FAILED');
    return true;
  });
  assert.equal(fake.state.exists, true);
});

test('long append-only research reaches a retained brief without resending growing conversation prefixes', async () => {
  const messages = [], contexts = [], calls = 24;
  let bridge, completion, fullContextBytes = 0;
  const reported = { input: 10, output: 2, cacheRead: 100, cacheWrite: 0, totalTokens: 112 };
  const fake = fakeDocker({
    onStart: ({ emit, finish }) => {
      bridge = new ModelBridge(emit);
      completion = (async () => {
        for (let index = 0; index < calls; index++) {
          messages.push({ role: 'user', content: `${index}:` + 'public-source-'.repeat(6500) });
          const context = { systemPrompt: 'One bounded public research request', tools: [], messages };
          contexts.push(structuredClone(context));
          fullContextBytes += Buffer.byteLength(JSON.stringify({ type: 'model_request', id: `model-${index + 1}`, context })) + 1;
          await bridge.request(context);
        }
        finish({ ...complete(), usage: { ...reported, modelCalls: calls } });
      })();
    },
    onModelResponse: ({ frame }) => { setImmediate(() => bridge.accept(frame)); },
  });
  let observed = 0;
  const answer = await fake.run(runOptions({ limits: { commandMs: 300, wallMs: 10000, drainMs: 50 },
    onModelRequest: async context => {
      assert.deepEqual(context, contexts[observed++]);
      // Provider-side input mutation must not change the host's next base snapshot.
      context.messages.push({ role: 'user', content: 'Provider-local mutation' });
      return { role: 'assistant', content: [], stopReason: 'toolUse', usage: reported };
    },
  }));
  await completion;
  assert.equal(observed, calls);
  assert.ok(fullContextBytes > 16 * 1024 * 1024);
  assert.ok(answer.runtime.transport.stdoutBytes < 3 * 1024 * 1024);
  assert.equal(answer.runtime.transport.outputLimitBytes, OUTPUT_LIMIT);
  assert.equal(answer.runtime.transport.frameLimitBytes, MAX_FRAME_BYTES);
  assert.equal(answer.runtime.transport.modelRequests, calls);
  assert.equal(answer.runtime.transport.deltaRequests, calls - 1);
  assert.equal(answer.runtime.usage.calls.measured, calls);
  assert.equal(answer.runtime.usage.tokens.totalTokens, calls * reported.totalTokens);
  assert.equal(answer.result.usage.totalTokens, reported.totalTokens, 'worker statistics remain separate, never added to host totals');
  assert.equal(answer.runtime.cleanup.confirmed, true);
  assert.equal(fake.state.exists, false);
});

test('invalid continuation base, repeated IDs and injected fields do not trigger another model call', async () => {
  for (const delta of [
    { type: 'model_request_delta', id: 'm2', baseId: 'stale', messages: [] },
    { type: 'model_request_delta', id: 'm1', baseId: 'm1', messages: [] },
    { type: 'model_request_delta', id: 'm2', baseId: 'm1', messages: [], apiKey: 'secret-fixture-token' },
  ]) {
    let calls = 0;
    const fake = fakeDocker({ onModelResponse: ({ emit }) => setImmediate(() => emit(delta)) });
    await assert.rejects(fake.run(runOptions({ onModelRequest: async () => { calls++; return { role: 'assistant', content: [] }; } })), error => {
      assert.equal(error.code, 'PROTOCOL');
      assert.equal(error.runtime.cleanup.confirmed, true);
      assert.doesNotMatch(JSON.stringify(failureReceipt(error)), /secret-fixture-token/);
      return true;
    });
    assert.equal(calls, 1);
  }
  const firstDelta = fakeDocker({ onStart: ({ emit }) => emit({ type: 'model_request_delta', id: 'm1', baseId: 'missing', messages: [] }) });
  await assert.rejects(firstDelta.run(runOptions()), error => error.code === 'PROTOCOL' && error.runtime.transport.modelRequests === 0);
});

test('small deltas cannot grow reconstructed model context beyond the existing frame limit', async () => {
  let calls = 0;
  const fake = fakeDocker({
    onStart: ({ emit }) => emit({ type: 'model_request', id: 'm1', context: { messages: [{ role: 'user', content: 'a'.repeat(20 * 1024 * 1024) }] } }),
    onModelResponse: ({ emit }) => setImmediate(() => emit({ type: 'model_request_delta', id: 'm2', baseId: 'm1',
      messages: [{ role: 'user', content: 'b'.repeat(13 * 1024 * 1024) }] })),
  });
  await assert.rejects(fake.run(runOptions({ onModelRequest: async () => { calls++; return { role: 'assistant', content: [] }; } })), error => {
    assert.equal(error.code, 'FRAME_LIMIT');
    assert.equal(error.runtime.transport.limit.kind, 'model-context');
    assert.equal(error.runtime.transport.limit.limitBytes, MAX_FRAME_BYTES);
    assert.equal(failureReceipt(error).code, 'FRAME_LIMIT');
    assert.equal(error.runtime.cleanup.confirmed, true);
    return true;
  });
  assert.equal(calls, 1);
});

test('cumulative diagnostic output remains bounded and differs from the per-frame failure', async () => {
  const mebibyte = Buffer.from('private-fixture-token'.repeat(49933).slice(0, 1024 * 1024));
  const fake = fakeDocker({ onStart: ({ child }) => { for (let index = 0; index <= 256; index++) child.stderr.write(mebibyte); } });
  await assert.rejects(fake.run(runOptions()), error => {
    const receipt = failureReceipt(error);
    assert.equal(error.code, 'OUTPUT_LIMIT');
    assert.equal(receipt.code, 'OUTPUT_LIMIT');
    assert.equal(receipt.transport.limit.kind, 'worker-output');
    assert.equal(OUTPUT_LIMIT, 256 * 1024 * 1024);
    assert.ok(receipt.transport.stderrBytes > OUTPUT_LIMIT);
    assert.doesNotMatch(JSON.stringify(receipt), /private-fixture-token/);
    assert.equal(receipt.usage.calls.started, 0);
    assert.equal(error.runtime.cleanup.confirmed, true);
    return true;
  });
});

test('provider error replies and oversized replies retain observed usage without leaking response text', async () => {
  const reported = { input: 10, output: 2, cacheRead: 50, cacheWrite: 0, totalTokens: 62 };
  for (const oversized of [false, true]) {
    const fake = fakeDocker({ modelErrorFrame: workerFailureFrame(request.requestId, scoutFailure('MODEL_REQUEST_FAILED')) });
    await assert.rejects(fake.run(runOptions({ onModelRequest: async () => ({ role: 'assistant',
      content: [{ type: 'text', text: oversized ? 'x'.repeat(MAX_FRAME_BYTES) : 'private-fixture-token' }],
      stopReason: oversized ? 'stop' : 'error', errorMessage: 'private-fixture-token', usage: reported }) })), error => {
      const receipt = failureReceipt(error);
      assert.equal(receipt.code, oversized ? 'FRAME_LIMIT' : 'MODEL_REQUEST_FAILED');
      assert.deepEqual(receipt.usage.tokens, reported);
      assert.equal(receipt.usage.calls.started, 1);
      assert.equal(receipt.usage.calls.measured, 1);
      assert.equal(receipt.usage.coverage, 'complete');
      assert.equal(receipt.cleanup, 'confirmed');
      assert.doesNotMatch(JSON.stringify(receipt), /private-fixture-token/);
      if (oversized) assert.equal(receipt.transport.limit.kind, 'host-frame');
      return true;
    });
  }
});

test('cancellation freezes pending usage and a late provider response cannot mutate the returned receipt', async () => {
  const control = new AbortController(), fake = fakeDocker();
  let resolveProvider, runtime;
  await assert.rejects(fake.run(runOptions({ signal: control.signal,
    onModelRequest: () => new Promise(resolve => { resolveProvider = resolve; queueMicrotask(() => control.abort()); }),
  })), error => {
    runtime = error.runtime;
    assert.equal(runtime.modelCallbackSettled, false);
    assert.equal(runtime.cleanup.confirmed, true);
    assert.equal(runtime.usage.calls.pending, 1);
    assert.equal(runtime.usage.coverage, 'unavailable');
    assert.equal(failureReceipt(error).code, 'MODEL_CLIENT_UNSETTLED');
    return true;
  });
  const frozen = JSON.stringify(runtime.usage);
  resolveProvider({ role: 'assistant', content: [], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(JSON.stringify(runtime.usage), frozen);
  assert.equal(fake.state.modelResponses.length, 0);
});

test('sanitized native callback failures carry reported counters into the final failure receipt', async () => {
  const reported = { input: 7, output: 1, cacheRead: 20, cacheWrite: 0, totalTokens: 28 };
  const fake = fakeDocker({ modelErrorFrame: workerFailureFrame(request.requestId, scoutFailure('MODEL_REQUEST_FAILED')) });
  await assert.rejects(fake.run(runOptions({ onModelRequest: async () => {
    throw Object.assign(scoutFailure('MODEL_REQUEST_FAILED'), { reportedUsage: { ...reported, raw: 'secret-fixture-token' } });
  } })), error => {
    assert.equal(failureReceipt(error).code, 'MODEL_REQUEST_FAILED');
    assert.deepEqual(failureReceipt(error).usage.tokens, reported);
    assert.doesNotMatch(JSON.stringify(error.runtime), /secret-fixture-token/);
    return true;
  });
});

test('large sources and a long answer arrive whole through the pipes, in small pieces', async () => {
  const text = Array.from({ length: 24000 }, (_, line) => `Rule ${line}: keep the label visible — always.`).join('\n');
  const sources = Array.from({ length: 9 }, (_, index) => ({ id: `page-${index}`, title: `Page ${index}`, locator: `https://example.org/${index}`,
    retrievedAt: '2026-12-29T10:00:00Z', text, sha256: digest(text) }));
  const large = createRequest({ question: request.question, scope: 'Scope. '.repeat(6000), mode: 'offline', sources, model });
  const result = { ...complete(), requestId: large.requestId, answer: 'Long answer. '.repeat(51000), sources,
    brief: { ...complete().brief, scope: large.scope } };
  const bytes = Buffer.from(JSON.stringify(result) + '\n');
  assert.ok(bytes.length > 10 * 1024 * 1024 && result.answer.length > 10 * 65536);
  const fake = fakeDocker({ onModelResponse: ({ child, close }) => { setImmediate(() => {
    for (let at = 0; at < bytes.length; at += 65536) child.stdout.write(bytes.subarray(at, at + 65536));
    setImmediate(() => close(0));
  }); } });
  const answer = await fake.run(runOptions({ request: large, limits: { commandMs: 3000, wallMs: 20000, drainMs: 500 } }));
  assert.deepEqual(fake.state.frames[0], large);
  assert.equal(answer.result.answer, result.answer);
  assert.deepEqual(answer.result.sources, sources);
  assert.equal(answer.runtime.transport.maxFrameBytes, bytes.length - 1);
});

test('a reached allowance is named to the worker, which can still deliver what it has', async () => {
  const fake = fakeDocker({ onModelError: ({ finish }) => setImmediate(() => finish()) });
  const answer = await fake.run(runOptions({ onModelRequest: async () => { throw scoutFailure('REQUEST_LIMIT'); } }));
  assert.equal(fake.state.frames.at(-1).type, 'model_error');
  assert.equal(fake.state.frames.at(-1).code, 'REQUEST_LIMIT');
  assert.equal(answer.result.status, 'incomplete');
  assert.equal(answer.runtime.failure, undefined);
  const without = fakeDocker({ modelErrorFrame: workerFailureFrame(request.requestId, scoutFailure('REQUEST_LIMIT')) });
  await assert.rejects(without.run(runOptions({ onModelRequest: async () => { throw scoutFailure('REQUEST_LIMIT'); } })), error => {
    assert.equal(failureReceipt(error).code, 'REQUEST_LIMIT');
    assert.equal(failureReceipt(error).origin, 'host-observed');
    return true;
  });
});
