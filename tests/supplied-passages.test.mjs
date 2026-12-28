import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createResearch } from '../worker/research.mjs';
import { selectPassages, suppliedModelBudget, workerPassages } from '../lib/supplied-passages.mjs';
import { createRequest, validateResult } from '../lib/worker-protocol.mjs';

const good = 'https://docs.example/v26.7.0/manual';
const model = { id: 'local', name: 'local', provider: 'fixture', input: ['text'], reasoning: false,
  contextWindow: 32000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
async function fixture(t, urls) {
  const root = await mkdtemp(join(tmpdir(), 'supplied-pages-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const req = createRequest({ mode: 'public', question: 'What controls checkpoint retention in v26.7.0?', scope: 'Supplied sources', sourceUrls: urls, model });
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

test('six actual model calls share the whole request budget and a stopped request retains its last cited finding', async t => {
  const { invoke, brief, finish } = await fixture(t, [good]);
  const { details } = await invoke('research_supplied', {}, async () => response(good, 'A checkpoint expires.'));
  await invoke('research_brief', brief([finding(details.pages[0].passages[0], 'A checkpoint expires.')]));
  let calls = 0;
  const bridge = suppliedModelBudget({ request: async () => ++calls });
  for (let i = 0; i < 6; i++) await bridge.request({});
  await assert.rejects(bridge.request({})); assert.equal(bridge.exhausted, true); assert.equal(calls, 6);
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
  const bridge = suppliedModelBudget({ request: async () => ++calls });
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

test('oversized supplied page: bounded excerpts retain exact late text, review scope remains partial', async t => {
  const {invoke,brief,finish}=await fixture(t,[good]);
  const quote='Checkpoint retention uses the smallest active lease.';
  const body='Introduction and navigation\n'.repeat(92000)+quote;
  let reads=0;
  const fetched=await invoke('research_supplied',{},async()=>{reads++;return response(good,body);});
  assert.equal(reads,1);
  const {passages, coverage}=fetched.details.pages[0];
  assert.match(coverage,/oversized/);
  assert.ok(passages.length<=4);
  const hit=passages.find(p=>p.text.includes(quote));
  assert.ok(hit.offset>2*1024*1024);
  assert.equal(body.slice(hit.offset,hit.offset+hit.text.length),hit.text);
  await invoke('research_brief',brief([finding(hit,quote)]));
  const checked=await finish(false);
  assert.equal(checked.status,'incomplete');
  assert.match(checked.brief.gaps.join(' '),/oversized/);
  assert.equal(checked.brief.findings[0].citations[0].quote,quote);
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

test('a brief exception competes for one passage without losing the top three or growing the budget',()=>{
  const request='Compare parcel labels, delivery routes, processing and shipping. Are labels required on all routes?';
  const section=(line)=>line+'\n'+'Plain filling.\n'.repeat(77);
  const text=Array.from({length:6},(_,i)=>section('Parcel labels delivery routes processing shipping '+i)).join('')+
    section('Unrelated.')+section('No labels. Monday delivery only.')+section('Unrelated.');
  const ordinary=text.replace('No labels.', 'By labels.');
  const plain=request.replace('Compare','List');
  assert.deepEqual(selectPassages(text,plain),selectPassages(ordinary,plain));
  const top=selectPassages(ordinary,request).slice(0,3).map(p=>p.offset);
  for(const rows of [selectPassages(text,request),workerPassages(text,request).passages]){
    assert.equal(rows.length,4);
    assert.ok(top.every(offset=>rows.some(p=>p.offset===offset)));
    assert.ok(rows.some(p=>p.text.includes('No labels. Monday delivery only.')));
    assert.ok(rows.every(p=>text.slice(p.offset,p.offset+p.text.length)===p.text&&p.text.length<=1560));
  }
  for(const unrelated of ['No refunds.','No labelsExtra.','No processing.','No label.']){
    const other=text.replace('No labels.',unrelated);
    assert.deepEqual(selectPassages(other,request).map(p=>p.offset),selectPassages(ordinary,request).map(p=>p.offset));
  }
});
