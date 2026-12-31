import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createResearch } from '../worker/research.mjs';
import { selectPassages, modelBudget } from '../lib/supplied-passages.mjs';
import { createRequest, validateResult } from '../lib/worker-protocol.mjs';
import { heldMegabytes } from './memory-fixture.mjs';

const good = 'https://docs.example/v26.7.0/manual';
const model = { id: 'local', name: 'local', provider: 'fixture', input: ['text'], reasoning: false,
  contextWindow: 32000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
async function fixture(t, urls, contextWindow = model.contextWindow) {
  const root = await mkdtemp(join(tmpdir(), 'supplied-pages-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const req = createRequest({ mode: 'public', question: 'What controls checkpoint retention in v26.7.0?', scope: 'Supplied sources', sourceUrls: urls, model: { ...model, contextWindow } });
  const research = createResearch(req, root, undefined, { suppliedOnly: true });
  await research.initialize();
  const invoke = (name, args, executeTool, signal) => research.tools.find(tool => tool.name === name).execute('fixture', args, signal, undefined, { executeTool });
  const brief = findings => ({ question: req.question, scope: req.scope, doneWhen: 'Cite the retention rule', questions: [], gaps: [], findings });
  const finish = async capped => validateResult({ type: 'result', version: 1, requestId: req.requestId,
    ...await research.finish('Fixture answer', capped), sources: research.sources() }, req);
  return { invoke, brief, finish, research };
}
const response = (url, content) => ({ result: { structuredContent: { urls: [{ url, content, status: 200 }] } } });
function finding(p, quote) {
  const start = p.text.slice(0, p.text.indexOf(quote)).split('\n').length;
  return { status: 'supported', claim: quote, reason: 'The supplied passage states this rule.',
    citations: [{ sourceId: p.sourceId, start, end: start, quote }] };
}

test('long versioned manual yields an exact late passage, with a single fetch shared by concurrent callers', async t => {
  const { invoke, brief, finish, research } = await fixture(t, [good]);
  const quote = 'Checkpoint retention uses the smallest active lease.';
  const text = 'Unrelated configuration section.\n'.repeat(8600) + quote;
  let calls = 0;
  const engine = async (name, args) => {
    calls++; assert.equal(name, 'fetch_content'); assert.deepEqual(args, { url: good, mode: 'raw', auth: false });
    return response(good, text);
  };
  const reads = await Promise.all([1, 2, 3].map(() => invoke('research_supplied', {}, engine)));
  assert.equal(calls, 1);
  assert.ok(!research.tools.some(t => ['research_search','research_fetch','web_search'].includes(t.name)));
  assert.ok(reads.slice(1).every(read => read.details.alreadyRead && !read.details.pages));
  const passages = reads[0].details.pages[0].passages;
  const hit = passages.find(p => p.text.includes(quote));
  assert.ok(hit.offset > 131072);
  for (const p of passages) assert.equal(text.slice(p.offset, p.offset + p.text.length), p.text);
  await invoke('research_brief', brief([finding(hit, quote)]));
  const result = await finish(false);
  assert.equal(result.status, 'complete');
  assert.equal(result.brief.findings[0].citations[0].locator, good);
});

test('wrong version, unread page and cited disagreement keep independent supported evidence in the partial brief', async t => {
  const wrong = good.replace('26.7.0', '25.0.0'), missing = 'https://unavailable.example/manual', contrary = 'https://other.example/manual';
  const { invoke, brief, finish } = await fixture(t, [good, wrong, missing, contrary]);
  const calls = [];
  const { details } = await invoke('research_supplied', {}, async (name, {url}) => {
    calls.push(url); assert.equal(name, 'fetch_content');
    if (url === missing) throw Error('upstream private detail');
    return response(url, url === good ? 'Retention is automatic.' : 'Retention is manual.');
  });
  assert.deepEqual(calls, [good, missing, contrary]);
  const f = finding(details.pages[0].passages[0], 'Retention is automatic.');
  const conflict = { ...f, status: 'conflicting', claim: 'The two manuals disagree about retention.',
    citations: [...f.citations, ...finding(details.pages[3].passages[0], 'Retention is manual.').citations] };
  await invoke('research_brief', brief([f, conflict]));
  const result = await finish(false);
  assert.equal(result.status, 'incomplete');
  assert.equal(result.brief.findings.length, 2);
  const gaps = result.brief.gaps.join(' ');
  for (const phrase of ['25.0.0','26.7.0','unavailable.example','disagree']) assert.ok(gaps.includes(phrase));
  assert.ok(!JSON.stringify(result).includes('upstream private detail'));
});

test('twelve actual model calls share the whole request budget and a stopped request retains its last cited finding', async t => {
  const { invoke, brief, finish } = await fixture(t, [good]);
  const { details } = await invoke('research_supplied', {}, async () => response(good, 'A checkpoint expires.'));
  await invoke('research_brief', brief([finding(details.pages[0].passages[0], 'A checkpoint expires.')]));
  let calls = 0;
  const bridge = modelBudget({ request: async () => ++calls });
  for (let i = 0; i < 12; i++) await bridge.request({});
  await assert.rejects(bridge.request({})); assert.equal(bridge.exhausted, true); assert.equal(calls, 12);
  const result = await finish(bridge.exhausted);
  assert.equal(result.status, 'incomplete');
  assert.equal(result.brief.findings[0].citations[0].quote, 'A checkpoint expires.');
  assert.match(result.brief.gaps.join(' '), /model call limit/);
});

test('abort during fetch stops before the next supplied page or another model request', async t => {
  const { invoke, research } = await fixture(t, [good, 'https://next.example/']);
  const controller = new AbortController(); let calls = 0;
  await assert.rejects(invoke('research_supplied', {}, async () => {
    calls++; controller.abort(); return response(good, 'Cancelled data');
  }, controller.signal));
  const bridge = modelBudget({ request: async () => ++calls });
  await assert.rejects(bridge.request({}, controller.signal));
  assert.equal(calls, 1); assert.deepEqual(research.sources(), []);
});

test('worker binds the request and saves an exact quote at its unique source lines', async t => {
  const { research, invoke, finish } = await fixture(t, [good]);
  const tool = research.tools.find(tool => tool.name === 'research_brief');
  assert.ok(!Object.hasOwn(tool.parameters.properties, 'scope'));
  assert.ok(!Object.hasOwn(tool.parameters.properties, 'question'));
  const source = await invoke('research_supplied', {}, async () => response(good,
    'Header\nOnly one writer\ncan commit at a time.\nRepeat.\nRepeat.'));
  const { sourceId } = source.details.pages[0].passages[0];
  const evidence = quote => ({
    doneWhen: 'Document the writer rule.', questions: [], gaps: [],
    findings: [{ claim: 'A single writer can commit.', status: 'supported',
      reason: 'The retained page states the rule.', citations: [{ sourceId, quote }] }],
  });
  await assert.rejects(invoke('research_brief', evidence('invented text')));
  await assert.rejects(invoke('research_brief', evidence('Repeat.')));
  await invoke('research_brief', evidence('Only one writer\ncan commit at a time.'));
  const reply = await finish(false);
  assert.equal(reply.status, 'complete');
  assert.equal(reply.brief.scope, 'Supplied sources');
  assert.equal(reply.brief.question, 'What controls checkpoint retention in v26.7.0?');
  const cite = reply.brief.findings[0].citations[0];
  assert.deepEqual([cite.start, cite.end, cite.locator], [2, 3, good]);
  assert.equal(cite.sha256, research.sources()[0].sha256);
});

test('excerpt handles expand to original snapshot citations and reject invented or decorated handles', async t => {
  const { research, invoke, finish } = await fixture(t, [good]);
  const original = '<p>Read transactions can overlap.\nOnly one writer can commit.</p>';
  const fetched = await invoke('research_supplied', {}, async () => response(good, original));
  const visible = JSON.parse(fetched.content[0].text);
  const ref = visible.pages[0].passages[0].excerpts.find(item => item.quote === 'Only one writer can commit.');
  assert.ok(ref);
  const submit = citation => invoke('research_brief', { questions: [], doneWhen: 'Describe concurrency.', gaps: [],
    findings: [{ claim: 'Only one writer can commit.', status: 'supported', reason: 'The manual states this.', citations: [citation] }] });
  await assert.rejects(submit({ excerptId: 'invented' }), /excerpt ID/);
  await assert.rejects(submit({ excerptId: ref.id, quote: 'replacement' }), /excerpt ID/);
  await submit({ excerptId: ref.id });
  const { brief, status } = await finish(false);
  assert.equal(status, 'complete');
  const cite = brief.findings[0].citations[0];
  assert.deepEqual([cite.quote, cite.start, cite.end, cite.locator], [ref.quote, 2, 2, good]);
  assert.equal(cite.sha256, research.sources()[0].sha256);
  assert.ok(original.split('\n')[cite.start - 1].includes(cite.quote));
});

test('a page far above the old size is kept whole: the best parts are shown, any other part can be read and cited', async t => {
  const { invoke, brief, finish, research } = await fixture(t, [good], 200000);
  const quote = 'Checkpoint retention uses the smallest active lease.', other = 'The blue cable carries 24 volts.';
  const lines = [...Array(50000).fill('Introduction and navigation'), other, ...Array(42000).fill('More navigation'), quote];
  const body = lines.join('\n');
  let reads = 0;
  const fetched = await invoke('research_supplied', {}, async () => { reads++; return response(good, body); });
  assert.equal(reads, 1);
  const [page] = fetched.details.pages;
  assert.equal(page.passages.length, 15);
  const hit = page.passages.find(p => p.text.includes(quote));
  assert.ok(hit.offset > 1.9 * 1024 * 1024);
  assert.equal(body.slice(hit.offset, hit.offset + hit.text.length), hit.text);
  // The model hears how much it has not seen and how to read it. Nothing is counted as a gap by itself.
  const visible = JSON.parse(fetched.content[0].text);
  assert.deepEqual([visible.pages[0].rest.lines, visible.pages[0].rest.characters], [lines.length, body.length]);
  assert.ok(visible.pages[0].rest.shown > 15000 && visible.pages[0].rest.shown < body.length);
  assert.match(visible.note, /shown in part.*research_read/);
  assert.ok(fetched.content[0].text.length < 60000);
  assert.equal(research.hasMore(), true);
  const { sourceId } = visible.pages[0].rest;
  const around = await invoke('research_read', { sourceId, start: 1, end: lines.length, offset: hit.offset });
  assert.ok(around.details.passage.startsWith(hit.text.slice(0, 1000)));
  const read = await invoke('research_read', { sourceId, start: 50001, end: 50001 });
  assert.equal(read.details.passage, other);
  await invoke('research_brief', brief([finding(hit, quote), { ...finding(hit, quote), claim: other,
    citations: [{ sourceId, quote: other }] }]));
  const checked = await finish(false);
  assert.equal(checked.status, 'complete');
  assert.deepEqual(checked.brief.findings[1].citations.map(c => [c.start, c.end, c.locator]), [[50001, 50001, good]]);
  assert.equal(checked.sources.find(source => source.id === sourceId).text, body);
});

test('a page that is shown whole has no rest, and a small model gets smaller parts', async t => {
  const short = await fixture(t, [good]);
  const whole = JSON.parse((await short.invoke('research_supplied', {}, async () => response(good, 'Retention is automatic.\n'.repeat(400)))).content[0].text);
  assert.equal(Object.hasOwn(whole.pages[0], 'rest'), false);
  assert.equal(Object.hasOwn(whole, 'note'), false);
  assert.equal(short.research.hasMore(), false);
  const small = await fixture(t, [good]);
  const text = Array.from({ length: 9000 }, (_, line) => `Line ${line} about retention.`).join('\n');
  const { details } = await small.invoke('research_supplied', {}, async () => response(good, text));
  assert.equal(details.pages[0].passages.length, 10);
  const { sourceId, lines } = details.pages[0].rest;
  const first = await small.invoke('research_read', { sourceId, start: 1, end: lines });
  assert.equal(first.details.passage.length, 16000);
  const next = await small.invoke('research_read', { sourceId, start: 1, end: lines, offset: first.details.nextOffset });
  assert.equal(first.details.passage + next.details.passage, text.slice(0, 32000));
});

test('thirty supplied pages are all read once, a few at a time, in the given order', async t => {
  const urls = Array.from({ length: 30 }, (_, index) => `https://docs.example/part-${index}`);
  const { invoke, brief, finish } = await fixture(t, urls, 200000);
  const calls = [];
  let active = 0, peak = 0;
  const { details, content } = await invoke('research_supplied', {}, async (_, { url }) => {
    calls.push(url); peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve)); active--;
    return response(url, `Rule ${urls.indexOf(url)} controls retention.\n` + 'A plain sentence that fills the page and has nothing to do with the question at all.\n'.repeat(300));
  });
  assert.deepEqual([...calls].sort(), [...urls].sort());
  assert.ok(peak <= 4);
  assert.deepEqual(details.pages.map(page => page.url), urls);
  assert.ok(details.pages.every((page, index) => page.passages[0].text.includes(`Rule ${index} controls`)));
  assert.ok(content[0].text.length < 90000);
  await invoke('research_brief', brief(details.pages.map((page, index) => finding(page.passages[0], `Rule ${index} controls retention.`))));
  const result = await finish(false);
  assert.equal(result.status, 'complete');
  assert.equal(result.brief.findings.length, 30);
});

test('a refused draft about given pages is kept as well, also one that names no gap', async t => {
  const { invoke, brief, finish } = await fixture(t, [good]);
  const { details: { pages: [{ passages: [passage] }] } } = await invoke('research_supplied', {}, async (_, { url }) => response(url, 'Records are kept for 37 days.'));
  await assert.rejects(invoke('research_brief', brief([finding(passage, 'kept for 37 days'), finding(passage, 'kept for two years')])), /findings\[1\]/);
  const done = await finish(true);
  assert.deepEqual(done.brief.findings.map(({ status, citations }) => [status, citations.length]), [['supported', 1], ['unverified', 0]]);
});

test('a wrong excerpt ID is named with its place, together with every other mistake, and does not cost the other findings', async t => {
  const { invoke, brief, finish } = await fixture(t, [good]);
  const read = await invoke('research_supplied', {}, async (_, { url }) => response(url, 'Records are kept for 37 days.'));
  const [passage] = JSON.parse(read.content[0].text).pages[0].passages, { id } = passage.excerpts[0];
  const cite = (claim, ...citations) => ({ claim, status: 'supported', reason: 'Stated.', citations });
  const draft = brief([cite('37 days.', { excerptId: id }), cite('Two.', { excerptId: 'e0000' }), cite('Three.', { excerptId: id }, { excerptId: 'e1111' }),
    cite('Four.', { excerptId: id, sourceId: passage.sourceId }), cite('Five.', { sourceId: passage.sourceId, quote: 'kept for two years' })]);
  const refused = await invoke('research_brief', draft).then(() => assert.fail('accepted'), error => error);
  for (const place of ['findings[1].citations[0]', 'findings[2].citations[1]', 'findings[3].citations[0]', 'findings[4].citations[0]'])
    assert.ok(refused.message.includes(place), refused.message);
  assert.match(refused.message, /Copy a displayed excerpt ID from this research request/);
  const done = await finish();
  assert.deepEqual(done.brief.findings.map(({ claim, status, citations }) => [claim, status, citations.length]),
    [['37 days.', 'supported', 1], ['Two.', 'unverified', 0], ['Three.', 'supported', 1], ['Four.', 'unverified', 0], ['Five.', 'unverified', 0]]);
});

test('pages that are too many to be kept do not fill the memory of the worker', async t => {
  const urls = Array.from({ length: 60 }, (_, index) => `https://docs.example/part-${index}`);
  const { invoke } = await fixture(t, urls, 200000);
  const before = await heldMegabytes();
  let peak = 0;
  // 60 pages of two million characters, two bytes each: 240 MB. The worker keeps 24 MiB of text.
  const { details } = await invoke('research_supplied', {}, async (_, { url }) => {
    if (urls.indexOf(url) % 10 === 9) peak = Math.max(peak, await heldMegabytes() - before);
    return response(url, Buffer.from(`检查 rule ${url}\n` + 'A plain sentence that fills the page and says nothing about it.\n'.repeat(31250)).toString());
  });
  const kept = details.pages.filter(page => page.rest).length;
  assert.equal(kept, 12);
  assert.ok(details.pages.every(page => page.passages.length === 1), 'every page is shown in part');
  assert.match(details.pages[59].gap, /Only a part of this page was kept\. It has 20000\d\d characters.*did not fit/);
  assert.ok(peak < 100, `${Math.round(peak)} MB while pages come in`);
  const left = await heldMegabytes() - before;
  assert.ok(left < 80, `${Math.round(left)} MB at the end`);
});

test('many pages do not flood a small model: the first are shown, every other one is kept and can be read', async t => {
  const urls = Array.from({ length: 100 }, (_, index) => `https://docs.example/part-${index}`);
  const { invoke, brief, finish } = await fixture(t, urls);
  const { content, details: read } = await invoke('research_supplied', {}, async (_, { url }) => response(url, 'A plain sentence that fills the page and says nothing about it.\n'.repeat(300) + `Rule ${urls.indexOf(url)} controls retention.`));
  const { pages, note } = JSON.parse(content[0].text);
  const shown = result => {
    const some = result.pages.filter(page => page.passages.length);
    assert.deepEqual(some.map(page => page.url), urls.slice(0, some.length));
    return some.reduce((sum, page) => sum + page.passages.reduce((size, part) => size + Buffer.byteLength(part.text), 0), 0);
  };
  // A third of a window of 32,000 tokens, and the addresses.
  assert.ok(content[0].text.length < 32000 * 1.5 + 100 * 300, String(content[0].text.length));
  assert.deepEqual(pages.map(page => page.url), urls);
  assert.ok(shown(read) > 28000 && shown(read) <= 32000, String(shown(read)));
  assert.ok(pages.every(page => page.rest?.sourceId));
  assert.match(note, /shown in part.*research_read/);
  const { sourceId, lines } = pages[99].rest;
  const { details } = await invoke('research_read', { sourceId, start: lines, end: lines });
  assert.equal(details.passage, 'Rule 99 controls retention.');
  await invoke('research_brief', brief([{ claim: details.passage, status: 'supported', reason: 'Stated.', citations: [{ sourceId, quote: details.passage }] }]));
  assert.equal((await finish(false)).brief.findings[0].citations[0].locator, urls[99]);

  // A text with three bytes per character needs more of the window: fewer pages are shown at once.
  const other = await fixture(t, urls);
  const chinese = await other.invoke('research_supplied', {}, async (_, { url }) => response(url, '这一行填满页面,但不回答问题。\n'.repeat(300) + urls.indexOf(url)));
  assert.ok(shown(chinese.details) > 28000 && shown(chinese.details) <= 32000, String(shown(chinese.details)));
});

test('numbers and short table cells stay visible, and overlapping passages show a sentence once', async t => {
  const { invoke, brief, finish } = await fixture(t, [good]);
  const row = '<tr><td>Checkpoint retention</td><td>12 MB</td><td>3.7 ms</td><td>1.2.3</td></tr>\n';
  const body = row + Array.from({ length: 60 }, (_, index) => `<p>Sentence ${index} explains the retention of checkpoints in detail.</p>\n`).join('');
  const fetched = await invoke('research_supplied', {}, async () => response(good, body));
  const [page] = JSON.parse(fetched.content[0].text).pages;
  const pieces = page.passages.flatMap(passage => passage.excerpts);
  const seen = pieces.map(piece => piece.quote ?? piece.text).join(' ');
  for (const cell of ['12 MB', '3.7 ms', '1.2.3']) assert.ok(seen.includes(cell), cell);
  for (let index = 0; index < 60; index++) assert.equal(seen.split(`Sentence ${index} explains the retention of checkpoints in detail.`).length, 2, `Sentence ${index}`);
  await invoke('research_brief', brief([{ claim: 'The limit is 12 MB.', status: 'supported', reason: 'The table says so.',
    citations: [{ sourceId: page.passages[0].sourceId, quote: '12 MB' }] }]));
  assert.equal((await finish(false)).status, 'complete');
});

test('the receipt of a saved brief does not repeat the brief to the model that has just written it', async t => {
  const { invoke, brief } = await fixture(t, [good, 'https://unavailable.example/manual']);
  const { details } = await invoke('research_supplied', {}, async (_, { url }) => {
    if (url !== good) throw Error('offline');
    return response(good, 'A checkpoint expires.');
  });
  const saved = await invoke('research_brief', brief([finding(details.pages[0].passages[0], 'A checkpoint expires.')]));
  const visible = JSON.parse(saved.content[0].text);
  assert.deepEqual({ ...visible, gapsAdded: visible.gapsAdded.length }, { saved: true, status: 'incomplete', findings: 1, gapsAdded: 1, semanticApproval: false });
  assert.match(visible.gapsAdded.join(' '), /unavailable\.example/);
  assert.equal(saved.details.brief.findings[0].claim, 'A checkpoint expires.');
});

test('only an accepted partial draft after supplied retrieval can finish without a redundant summary',async t=>{
 const {invoke,brief,finish}=await fixture(t,[good]);
 const text='The recommended retention is two days.';
 const pages=(await invoke('research_supplied',{},async()=>response(good,text))).details.pages;
 const source=pages[0].passages[0].sourceId;
 const item={claim:text,status:'supported',reason:'Exact instruction.',citations:[{sourceId:source,start:1,end:1,quote:text}]};
 await assert.rejects(invoke('research_brief',brief([{...item,citations:[]}])));
 const complete=await invoke('research_brief',brief([item]));
 assert.notEqual(complete.terminate,true);
 const missing={...brief([item]),gaps:['Missing information about archival.']};
 const partial=await invoke('research_brief',missing);
 assert.equal(partial.terminate,true);
 const checked=await finish(false);
 assert.equal(checked.status,'incomplete');
 assert.deepEqual(checked.brief.findings,complete.details.brief.findings);
 const citation=checked.brief.findings[0].citations[0];
 assert.equal(citation.quote,text);assert.equal(citation.locator,good);
 assert.match(citation.sha256,/^[a-f0-9]{64}$/);assert.ok(Number.isFinite(Date.parse(citation.retrievedAt)));
 assert.deepEqual(checked.brief.gaps,missing.gaps);
 assert.equal(partial.details.semanticApproval,false);
});

test('the worker counts every supplied comparison page and the host rejects an erased gap',async t=>{
 const extra='https://alternate.example/manual';
 const {invoke,brief,finish}=await fixture(t,[good,extra]);
 let active=0,peak=0;
 const {details}=await invoke('research_supplied',{},async(_,{url})=>{
   peak=Math.max(peak,++active);
   await new Promise(resolve=>setImmediate(resolve));active--;
   return response(url,url===good?'Retention is automatic.':'Automatic by default.');
 });
 assert.equal(peak,2);
 const first=finding(details.pages[0].passages[0],'Retention is automatic.');
 const second=finding(details.pages[1].passages[0],'Automatic by default.');
 const save=await invoke('research_brief',brief([first]));
 assert.equal(save.details.status,'incomplete');
 const partial=await finish();
 assert.match(partial.brief.gaps.join(' '),/Source 2.*no cited passage/);
 const fake={...partial,status:'complete',brief:{...partial.brief,gaps:[]}};
 const request=createRequest({mode:'public',question:partial.brief.question,scope:partial.brief.scope,sourceUrls:[good,extra],model});
 assert.throws(()=>validateResult({...fake,requestId:request.requestId},request),/status/);
 const complete=await invoke('research_brief',brief([first,second]));
 assert.equal(complete.details.status,'complete'); // coverage alone, independent of factual agreement
});

test('a brief exception competes for the last passage without losing the best matches or growing the budget',()=>{
  const request='Compare parcel labels, delivery routes, processing and shipping. Are labels required on all routes?';
  const section=(line)=>line+'\n'+'Plain filling.\n'.repeat(77);
  const text=Array.from({length:6},(_,i)=>section('Parcel labels delivery routes processing shipping '+i)).join('')+
    section('Unrelated.')+section('No labels. Monday delivery only.')+section('Unrelated.');
  const ordinary=text.replace('No labels.', 'By labels.');
  const plain=request.replace('Compare','List');
  assert.deepEqual(selectPassages(text,plain),selectPassages(ordinary,plain));
  const top=selectPassages(ordinary,request).slice(0,3).map(p=>p.offset);
  for(const rows of [selectPassages(text,request),selectPassages(text,request,6)]){
    assert.ok([4,6].includes(rows.length));
    assert.ok(top.every(offset=>rows.some(p=>p.offset===offset)));
    assert.ok(rows.some(p=>p.text.includes('No labels. Monday delivery only.')));
    assert.ok(rows.every(p=>text.slice(p.offset,p.offset+p.text.length)===p.text&&p.text.length<=1560));
  }
  for(const unrelated of ['No refunds.','No labelsExtra.','No processing.','No label.']){
    const other=text.replace('No labels.',unrelated);
    assert.deepEqual(selectPassages(other,request).map(p=>p.offset),selectPassages(ordinary,request).map(p=>p.offset));
  }
});

test('a very long page without line breaks is searched as fast as one with them', () => {
  const page = 'word '.repeat(1600000) + 'Checkpoint retention is seven days.';
  const started = performance.now();
  const passages = selectPassages(page, 'How long is checkpoint retention?', 6);
  const took = performance.now() - started;
  assert.ok(passages.some(passage => passage.text.includes('Checkpoint retention is seven days.')));
  // It took 11 seconds, in the direct mode with Pi standing still. Half a second is usual now.
  assert.ok(took < 5000, `${Math.round(took)} ms`);
});

test('no passage begins or ends inside a character: every one is whole, can be read on from its place, and can be cited', async t => {
  // An emoji is two units long. Every border of a passage once falls into the middle of one.
  for (const [name, line] of [['emoji', '😀'.repeat(37) + 'x'], ['Chinese with emoji', '检查点保留七天😀,谁可以更改它?👍🏽'.repeat(5)], ['no line break', '🚀']]) {
    const page = name === 'no line break' ? 'a' + line.repeat(90000) : Array(4000).fill(line).join('\n');
    const { invoke, research } = await fixture(t, [good], 200000);
    const { details } = await invoke('research_supplied', {}, async () => response(good, page));
    const [{ passages, rest }] = details.pages;
    assert.ok(passages.length > 3, name);
    for (const { offset, text } of passages) {
      assert.ok(text.isWellFormed(), `${name}: the passage at ${offset} ends or begins inside a character`);
      assert.equal(page.slice(offset, offset + text.length), text);
      const on = await invoke('research_read', { sourceId: rest.sourceId, start: 1, end: rest.lines, offset });
      assert.ok(on.details.passage.startsWith(text), `${name}: reading on at ${offset}`);
    }
    assert.ok(research.sources().every(source => source.text.isWellFormed()));
  }
});
