import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_FRAME_BYTES, LineReader, createRequest, validateRequest, validateResult, validateSources, parseFrame, encodeFrame } from '../lib/worker-protocol.mjs';
import { digest } from '../lib/catalog.mjs';

const source = { id: 'release', title: 'Release notes', locator: 'fixture:release',
  retrievedAt: '2026-10-30T00:00:00Z', text: 'Capacity is 12.', sha256: digest('Capacity is 12.') };
const model = { provider: 'fixture', id: 'fixture', name: 'Fixture', reasoning: true,
  input: ['text'], contextWindow: 32000, maxTokens: 4096,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const request = () => createRequest({ question: 'What is the capacity?', scope: 'This release only', mode: 'offline', sources: [source], model, thinkingLevel: 'max' });
const completion = req => ({ type: 'result', version: 1, requestId: req.requestId, status: 'complete',
  answer: 'Capacity is 12.', sources: [source], brief: { question: req.question, scope: req.scope,
    questions: [], doneWhen: 'Capacity is evidenced.', gaps: [], findings: [{ claim: 'Capacity is 12.',
      status: 'supported', reason: 'The release notes state the capacity.',
      citations: [{ sourceId: 'release', start: 1, end: 1, quote: 'Capacity is 12.' }] }] } });

test('request carries only selected model metadata and rejects extra authority or credentials', () => {
  const req = request();
  assert.deepEqual(parseFrame(encodeFrame(req)), req);
  assert.equal(req.thinkingLevel, 'max');
  assert.deepEqual(createRequest({ ...req, model: { ...model, cost: { ...model.cost, tiers: [{ arbitrary: true }] } } }).model.cost, model.cost);
  assert.throws(() => validateRequest({ ...req, dockerArgs: ['--privileged'] }));
  assert.throws(() => validateRequest({ ...req, model: { ...model, apiKey: 'private' } }));
  assert.throws(() => validateRequest({ ...req, mode: 'protected' }));
  assert.throws(() => validateRequest({ ...req, sources: [{ ...source, text: 'Changed' }] }));
});

test('completion binds request, citations and immutable source inputs', () => {
  const req = request(), done = completion(req);
  assert.equal(validateResult(done, req).brief.findings[0].citations[0].sha256, source.sha256);
  assert.throws(() => validateResult({ ...done, requestId: 'other' }, req));
  assert.throws(() => validateResult({ ...done, brief: { ...done.brief, scope: 'other' } }, req));
  assert.throws(() => validateResult({ ...done, sources: [{ ...source, locator: 'fake:source' }] }, req));
  assert.throws(() => validateResult({ ...done, sources: [...done.sources, { ...source, id: 'invented' }] }, req));
  const invented = structuredClone(done);
  invented.brief.findings[0].citations[0].quote = 'Capacity is unlimited';
  assert.throws(() => validateResult(invented, req));
});

test('oversized protocol data is rejected before dispatch and says how big it is', () => {
  const over = 'x'.repeat(MAX_FRAME_BYTES);
  assert.throws(() => encodeFrame({ text: over }), error => error.code === 'FRAME_LIMIT' && /has 335\d{5} bytes; at most 33554432/.test(error.message));
  assert.throws(() => parseFrame(over + 'x'), { code: 'FRAME_LIMIT' });
  assert.throws(() => createRequest({ ...request(), question: 'x'.repeat(100001) }), error => error.code === 'REQUEST_SIZE' &&
    /question has 100001 characters; at most 100000/.test(error.message));
});

test('ten times the old sizes pass whole: a long question and scope, large sources and a long answer', () => {
  const page = index => {
    const text = Array.from({ length: 22000 }, (_, line) => `Page ${index}, rule ${line}: keep the "visible" label — always.`).join('\n');
    return { id: `page-${index}`, title: 'Long page '.repeat(300), locator: `https://example.org/${'long-path/'.repeat(1000)}${index}`, retrievedAt: source.retrievedAt, text, sha256: digest(text) };
  };
  const sources = Array.from({ length: 8 }, (_, index) => page(index));
  assert.ok(sources[0].text.length > 10 * 131072 * 0.9 && Buffer.byteLength(JSON.stringify(sources)) > 10 * 1024 * 1024);
  const long = { question: 'What about this rule? '.repeat(1900), scope: 'These pages only. '.repeat(2300) };
  assert.ok(long.question.length > 40000 && long.scope.length > 40000);
  const req = parseFrame(encodeFrame(createRequest({ ...long, mode: 'offline', sources, model })));
  assert.deepEqual(validateRequest(req), req);
  const quote = 'Page 7, rule 21999: keep the "visible" label';
  const done = parseFrame(encodeFrame({ type: 'result', version: 1, requestId: req.requestId, status: 'complete',
    answer: 'Keep the label visible. '.repeat(28000), sources, brief: { ...long, questions: [], doneWhen: 'Known.', gaps: [],
      findings: [{ claim: 'Labels stay visible.', status: 'supported', reason: 'The page says so.', citations: [{ sourceId: 'page-7', start: 22000, end: 22000, quote }] }] } }));
  assert.ok(done.answer.length > 10 * 65536);
  const result = validateResult(done, req);
  assert.equal(result.answer, done.answer);
  assert.deepEqual(result.sources, sources);
  assert.equal(result.brief.question, long.question);
  assert.equal(result.brief.findings[0].citations[0].quote, quote);
});

test('sources above the last limit say how big they are', () => {
  const text = 'x'.repeat(7 * 1024 * 1024);
  const sources = Array.from({ length: 4 }, (_, index) => ({ ...source, id: `page-${index}`, text, sha256: digest(text) }));
  assert.throws(() => validateSources(sources), /have 293\d{5} bytes; at most 25165824/);
});

test('a worker and an extension of different versions refuse each other before any model request', () => {
  const req = request();
  assert.equal(req.version, 2);
  assert.throws(() => validateRequest({ ...req, version: 1 }), /Unsupported Scout worker request/);
});

test('lines are put together from many small pieces, and an endless line is stopped', () => {
  const reader = new LineReader();
  const long = JSON.stringify({ text: 'ü'.repeat(3 * 1024 * 1024) });
  const bytes = Buffer.from(`first\n${long}\n\nlast\nopen`);
  const lines = [];
  for (let at = 0; at < bytes.length; at += 65521) for (const line of reader.read(bytes.subarray(at, at + 65521))) lines.push(line.toString('utf8'));
  assert.deepEqual(lines, ['first', long, '', 'last']);
  assert.equal(reader.waiting, 4);
  const endless = new LineReader(), piece = Buffer.alloc(1024 * 1024, 'x');
  assert.throws(() => { for (let index = 0; index < 40; index++) [...endless.read(piece)]; }, { code: 'FRAME_LIMIT', bytes: MAX_FRAME_BYTES + piece.length });
});
