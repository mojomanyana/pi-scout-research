import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareDirectEvidence, buildDirectBrief } from '../lib/direct-brief.mjs';
import { digest } from '../lib/catalog.mjs';
import { validateResult, createRequest } from '../lib/worker-protocol.mjs';
import { briefOutcome } from '../lib/brief.mjs';

const url = 'https://example.org/v1.0.0/rules';
const missing = 'https://example.org/missing';
const model = { provider: 'fixture', id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'],
  contextWindow: 32000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const ask = urls => createRequest({ mode: 'public', question: 'Which rule for v1.0.0?', scope: 'Public', sourceUrls: urls, model });
const page = { url, passages: [{ text: 'Header\r\nVersion 1 only.' }] };
const extract = { sourceId: 'p1-1', quote: 'Version 1 only.' };
const selection = (e = extract, gaps = []) => JSON.stringify({ extracts: [e], gaps });
const run = (evidence, text) => {
  const result = buildDirectBrief(evidence, text);
  assert.equal(result.status, briefOutcome(result.brief));
  return result;
};

test('a free answer cannot inherit an unrelated first quote, even with no failed pages', () => {
  const e = prepareDirectEvidence(ask([url]), [page]);
  for (const reply of ['Version 99 is available.', selection({ ...extract, quote: 'Version 99' }),
    selection({ ...extract, claim: 'Version 99' }), selection({ ...extract, sourceId: 'p2-1' }),
    selection({ ...extract, quote: 'Version 1' }), JSON.stringify({ extracts: [extract], gaps: [], claim: 'Version 99' })]) {
    const { brief, status } = run(e, reply);
    assert.equal(status, 'incomplete');
    assert.equal(brief.findings[0].status, 'unverified');
    assert.deepEqual(brief.findings[0].citations, []);
  }
});

test('exact lines pass the worker protocol with the actual passage digest and line number', () => {
  const request = ask([url]);
  const e = prepareDirectEvidence(request, [page]);
  const { brief, status } = run(e, selection());
  assert.equal(status, 'complete');
  const citation = brief.findings[0].citations[0];
  assert.equal(citation.start, 2);
  assert.equal(citation.sha256, digest(page.passages[0].text));
  const wire = { type: 'result', version: 1, requestId: request.requestId, status, brief, sources: e.sources, answer: extract.quote };
  assert.deepEqual(validateResult(wire, request).brief.findings, brief.findings);
  assert.throws(() => validateResult({ ...wire, status: 'incomplete' }, request));
});

test('empty, absent, wrong, failed and release-mismatched pages remain explicit', () => {
  const wrong = url.replace('1.0.0', '2.0.0');
  for (const item of [{ url: missing, passages: [] }, undefined, { ...page, url },
    { url: missing, error: 'HTTP 503' }, { ...page, url: wrong }]) {
    const req = ask([url, item?.url === wrong ? wrong : missing]);
    const evidence = prepareDirectEvidence(req, [page, item]);
    const { brief, status } = run(evidence, selection());
    assert.equal(status, 'incomplete');
    assert.equal(brief.findings[0].status, 'supported');
    assert.equal(brief.gaps.length, 1);
    assert.equal(evidence.sources.length, 1);
    assert.equal(evidence.pages[1].ok, false);
    if (item?.url === wrong) assert.match(brief.gaps[0], /2\.0\.0/);
  }
});

test('additional limitations survive independently of page coverage', () => {
  const e = prepareDirectEvidence(ask([url]), [page]);
  const { brief, status } = run(e, selection(extract, ['Source conflict']));
  assert.equal(status, 'incomplete');
  assert.deepEqual(brief.gaps, ['Source conflict']);
});

test('no evidence can be invented from omitted, repeated or oversized lines', () => {
  const repeated = extract.quote + '\n' + extract.quote;
  for (const line of [repeated, 'words '.repeat(26).trim(), 'x'.repeat(1100), 'x'.repeat(24001)]) {
    const e = prepareDirectEvidence(ask([url]), [{ url, passages: [{ text: line }] }]);
    const bad = run(e, selection({ ...extract, quote: line.split('\n')[0] }));
    assert.equal(bad.status, 'incomplete');
    if (line.length > 24000) assert.match(bad.brief.gaps.join(' '), /omitted/);
  }
});

test('a model cannot drop a fetch error or inject provider diagnostics through failed pages', () => {
  const e = prepareDirectEvidence(ask([url, missing]), [page, { url: missing, error: 'private-fetch-diagnostic' }]);
  const result = run(e, selection());
  assert.equal(result.status, 'incomplete');
  assert.doesNotMatch(JSON.stringify([result, e]), /private-fetch-diagnostic/);
  assert.match(result.brief.gaps[0], /Fetch failed/);
});

test('the original contradiction remains a hold after serialization', () => {
  const e = prepareDirectEvidence(ask([url, missing]), [page, { url: missing, error: 'HTTP 503' }]);
  const restored = JSON.parse(JSON.stringify(run(e, 'Version 99 is available.')));
  assert.equal(briefOutcome(restored.brief), 'incomplete');
  assert.equal(restored.brief.findings[0].status, 'unverified');
  assert.match(restored.brief.gaps.join(' '), /HTTP 503/);
});

test('a reachable dissenting page cannot disappear merely because the answer selected another page',()=>{
  const counter = 'https://counter.example.org/rules';
  const evidence=prepareDirectEvidence(ask([url,counter]), [page,{url:counter,passages:[{text:'Version 2 also.'}]}]);
  const only=run(evidence,selection());
  assert.equal(only.status,'incomplete');
  assert.match(only.brief.gaps.join(' '), /Source 2.*no cited passage/);
  const both=run(evidence,JSON.stringify({extracts:[extract,{sourceId:'p2-1',quote:'Version 2 also.'}],gaps:['Conflicting coverage.']}));
  assert.equal(both.status,'incomplete');
  assert.equal(both.brief.findings.length,2);
  assert.equal(briefOutcome({findings:[{status:'conflicting'}],gaps:[]}), 'incomplete');
});
