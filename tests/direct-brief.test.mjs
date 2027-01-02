import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareDirectEvidence, buildDirectBrief, passagesPerPage } from '../lib/direct-brief.mjs';
import { digest } from '../lib/catalog.mjs';
import { validateResult, createRequest } from '../lib/worker-protocol.mjs';
import { briefOutcome } from '../lib/brief.mjs';

const url = 'https://example.org/v1.0.0/rules';
const missing = 'https://example.org/missing';
const model = { provider: 'fixture', id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'],
  contextWindow: 32000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const ask = (urls, more = {}) => createRequest({ mode: 'public', question: 'Which rule for v1.0.0?', scope: 'Public', sourceUrls: urls, model, ...more });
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
  for (const line of [repeated, 'words '.repeat(26).trim(), 'x'.repeat(1100), 'x'.repeat(33000)]) {
    const e = prepareDirectEvidence(ask([url]), [{ url, passages: [{ text: line }] }]);
    const bad = run(e, selection({ ...extract, quote: line.split('\n')[0] }));
    assert.equal(bad.status, 'incomplete');
    if (line.length > 32000) assert.match(bad.brief.gaps.join(' '), /omitted/);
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

test('many extracts and long gaps are kept, and an answer in another form is kept whole', () => {
  const lines = Array.from({ length: 60 }, (_, index) => `Rule ${index} holds for version 1.`);
  const e = prepareDirectEvidence(ask([url]), [{ url, passages: [{ text: lines.join('\n') }] }]);
  const gaps = Array.from({ length: 50 }, (_, index) => `Gap ${index}: ${'g'.repeat(3000)}`);
  const { brief } = run(e, JSON.stringify({ extracts: lines.map(quote => ({ sourceId: 'p1-1', quote })), gaps }));
  assert.deepEqual(brief.findings.map(finding => finding.claim), lines);
  assert.deepEqual(brief.gaps, gaps);
  const free = 'The rules in my own words. ' + 'A sentence of the answer. '.repeat(4000) + 'The end.';
  assert.equal(run(e, free).brief.findings[0].claim, free);
  assert.doesNotMatch(e.prompt, /up to six|at most (?!25 words)/i);
});

test('the evidence fits the model and the allowance, every page gets its share, and shortened pages are named', () => {
  const urls = Array.from({ length: 6 }, (_, index) => `https://example.org/v1.0.0/part-${index}`), text = 'A line of the page.\n'.repeat(78);
  const read = (request, more = {}) => prepareDirectEvidence(request, urls.map(url => ({ url, characters: 900000, ...more,
    passages: Array.from({ length: passagesPerPage(request) }, (_, index) => ({ offset: 1600 * index, text })) })));
  const large = ask(urls, { model: { ...model, contextWindow: 200000 } });
  for (const [request, count] of [[ask(urls), 3], [large, 6], [ask([url], { model: { ...model, contextWindow: 200000 } }), 40],
    [ask(urls, { model: { ...model, contextWindow: 200000 }, allowance: { calls: 1, tokens: 16000 } }), 1]]) assert.equal(passagesPerPage(request), count);
  const e = read(ask(urls));
  assert.ok(e.prompt.length < 34000, String(e.prompt.length));
  assert.equal(e.sources.length, 18);
  assert.deepEqual(e.gaps, []);
  assert.deepEqual(e.pages[5], { url: urls[5], ok: true, shown: 3 * text.length, characters: 900000 });
  assert.match(e.prompt, /"shownInPart":\["Source 1","Source 2","Source 3","Source 4","Source 5","Source 6"\]/);
  // A page that never ended was read up to a point: that is a gap.
  assert.match(read(large, { cut: true }).gaps.join(' '), /Source 6 \(example\.org\): Only the first 16 MiB were read\./);
  // Nothing fits an allowance that is almost used up. The request is then refused before it is sent.
  assert.equal(read(ask(urls, { allowance: { calls: 1, tokens: 1024 } })).sources.length, 0);
});

test('a text with three bytes per character fits what is left of the allowance, and only the shown parts are counted as read', () => {
  const urls = ['https://example.org/zh/one', 'https://example.org/zh/two'], text = '这一行说明检查点保留多久,以及谁可以更改它。\n'.repeat(60);
  const request = ask(urls, { model: { ...model, contextWindow: 200000 }, allowance: { calls: 1, tokens: 40000 } });
  const e = prepareDirectEvidence(request, urls.map(url => ({ url, characters: 900000,
    passages: Array.from({ length: passagesPerPage(request) }, (_, index) => ({ offset: 1600 * index, text })) })));
  // The host counts three bytes for a token and adds room for the answer.
  const tokens = Buffer.byteLength(JSON.stringify({ messages: [{ role: 'user', content: e.prompt }] })) / 3 + 256 + 8192;
  assert.ok(tokens <= 40000, String(tokens));
  assert.ok(e.sources.length >= 10, String(e.sources.length));
  assert.equal(e.pages.reduce((sum, page) => sum + (page.shown ?? 0), 0), e.sources.length * text.length);
  assert.match(e.gaps.join(' '), /Source 2 \(example\.org\): Evidence omitted: it did not fit into one model request\./);
});

test('a wrong extract does not cost the others: it is kept as an unverified claim and counted', () => {
  const long = 'Every word of this long line counts, but it has more than twenty-five of them, and so it cannot be quoted as a whole here, only its first part can stay.';
  const lines = [...Array.from({ length: 40 }, (_, index) => `Rule ${index} holds for version 1.`), long, 'Twice.', 'Twice.', '检查点保留七天😀'.repeat(200)];
  const e = prepareDirectEvidence(ask([url]), [{ url, passages: [{ text: lines.join('\n') }] }]);
  const good = lines.slice(0, 40).map(quote => ({ sourceId: 'p1-1', quote }));
  const wrong = ['My own words.', long, 'Twice.', lines.at(-1)].map(quote => ({ sourceId: 'p1-1', quote }));
  const { brief, status } = run(e, JSON.stringify({ extracts: [...good.slice(0, 20), ...wrong, { sourceId: 'p9-9', quote: 'Elsewhere.' }, good[0], ...good.slice(20)], gaps: ['No date is given.'] }));
  assert.equal(status, 'incomplete');
  const of = status => brief.findings.filter(finding => finding.status === status);
  assert.deepEqual(of('supported').map(finding => finding.claim), lines.slice(0, 40));
  assert.deepEqual(of('supported')[39].citations.map(citation => [citation.start, citation.quote]), [[40, lines[39]]]);
  const claims = of('unverified').map(finding => finding.claim);
  assert.deepEqual([claims[0], claims[2], claims[4]], ['My own words.', 'Twice.', 'Elsewhere.']);
  assert.equal(claims[1], long.split(' ').slice(0, 25).join(' ') + ' …');
  assert.ok(claims[3].length <= 1002 && claims[3].isWellFormed());
  assert.ok(of('unverified').every(finding => finding.citations.length === 0 && /exact line/.test(finding.reason)));
  assert.deepEqual(brief.gaps, ['No date is given.', '5 of 46 extracts are not one exact line of a shown passage with at most 25 words. They are kept as unverified claims.']);
});

test('an answer that was cut, or that stands in a code fence, keeps its complete extracts and its whole text', () => {
  const lines = Array.from({ length: 30 }, (_, index) => `Rule ${index} { holds } for "version 1".`);
  const e = prepareDirectEvidence(ask([url]), [{ url, passages: [{ text: lines.join('\n') }] }]);
  const whole = JSON.stringify({ extracts: lines.map(quote => ({ sourceId: 'p1-1', quote })), gaps: ['No date.'] });
  for (const [answer, count] of [[whole.slice(0, whole.indexOf('Rule 20') + 4), 20], ['```json\n' + whole + '\n```\nThe page says nothing about dates.', 30]]) {
    const { brief, status } = run(e, answer);
    assert.equal(status, 'incomplete');
    assert.deepEqual(brief.findings.slice(0, -1).map(finding => [finding.claim, finding.status]), lines.slice(0, count).map(line => [line, 'supported']));
    assert.deepEqual([brief.findings.at(-1).claim, brief.findings.at(-1).status], [answer, 'unverified']);
    assert.match(brief.gaps.join(' '), /did not provide a valid selection/);
  }
});
