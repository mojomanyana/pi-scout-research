import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { Catalog, digest } from '../lib/catalog.mjs';
import { BriefStore, validateBrief } from '../lib/brief.mjs';
import { destinationIdentity } from '../lib/brief-reference.mjs';
import { briefCorrection } from '../lib/brief-validation.mjs';
import { consolidate } from '../extension/worker-citations.mjs';

async function scenario(t) {
  const root = await mkdtemp(join(tmpdir(),'scout-reuse-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const entries = [];
  const ctx={sessionManager:{getBranch:()=>entries},model:{provider:'test',id:'sample',api:'fixture',baseUrl:'https://example.invalid'},
    modelRegistry:{getApiKeyAndHeaders:async()=>({ok:true})}};
  const destination=await destinationIdentity(ctx);
  const text='This sample runs offline.';
  const source={id:'passage-abc',title:'Sample',locator:'https://example.invalid',retrievedAt:'2026-01-01T00:00:00Z',text,sha256:digest(text)};
  const citation={sourceId:source.id,start:1,end:1,quote:text};
  const input={question:'Question',scope:'Sample',questions:[],doneWhen:'Sample',findings:[
    {claim:'Runs offline',status:'supported',reason:'Source',citations:[citation]}],gaps:[]};
  const saved=await new BriefStore(root).save('owner',validateBrief({...input,gaps:['Needs a test']},new Catalog({version:1,sources:[source]})));
  entries.push({type:'custom',customType:'scout-worker-brief-v2',data:{destination,reference:saved.reference,researchStatus:'incomplete'}});
  const run=()=>consolidate({input,ctx,root,destination,catalog:new Catalog({version:1,sources:[]}),current:()=>true});
  return {run,citation,source,ctx,entries,saved};
}

test('reuse an exact citation or a verbatim fragment while retaining source metadata and gaps',async t=>{
  const f=await scenario(t);
  for(const quote of [f.source.text,'runs offline']){
    f.citation.quote=quote;
    const {brief,evidence}=await f.run();
    const c=brief.findings[0].citations[0];
    assert.equal(c.sha256,f.source.sha256);
    assert.equal(c.locator,f.source.locator);
    assert.equal(c.quote,quote);
    assert.equal(evidence[0].reference.sha256,f.saved.sha256);
    assert.match(brief.gaps.join(' '),/partial Scout/);
  }
});
test('wrong range, changed quote, foreign destination, dropped reference or tampering cannot supply evidence',async t=>{
  const f=await scenario(t);
  f.citation.start=2;await assert.rejects(f.run);
  f.citation.start=1;f.citation.quote='something else';await assert.rejects(f.run);
  f.citation.quote=f.source.text;f.ctx.model.id='other';await assert.rejects(f.run);
  f.ctx.model.id='sample';const entry=f.entries.pop();await assert.rejects(f.run);
  f.entries.push(entry);await writeFile(f.saved.path,'changed');await assert.rejects(f.run);
});
// Sixty worker briefs of one branch, each with eight citations, and a summary that cites all of them.
async function manyBriefs(t){
  const root = await mkdtemp(join(tmpdir(),'scout-reuse-many-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const entries=[],store=new BriefStore(root);
  const ctx={sessionManager:{getBranch:()=>entries},model:{provider:'test',id:'sample',api:'fixture',baseUrl:'https://example.invalid'},
    modelRegistry:{getApiKeyAndHeaders:async()=>({ok:true})}};
  const destination=await destinationIdentity(ctx);
  const findings=[];
  for(let i=0;i<60;i++){
    const text=Array.from({length:200},(_,line)=>`Round ${i} line ${line+1} of the page.`).join('\n');
    const source={id:`page-${i}`,title:`Page ${i}`,locator:`https://example.invalid/${i}`,retrievedAt:'2026-01-01T00:00:00Z',text,sha256:digest(text)};
    const citations=Array.from({length:8},(_,n)=>({sourceId:source.id,start:n+1,end:n+1,quote:`Round ${i} line ${n+1} of the page.`}));
    const finding={claim:`Round ${i}`,status:'supported',reason:'Source',citations};
    const saved=await store.save('owner',validateBrief({question:'Question',scope:'Sample',questions:[],doneWhen:'Sample',findings:[finding],gaps:[]},
      new Catalog({version:1,sources:[source]})));
    entries.push({type:'custom',customType:'scout-worker-brief-v2',data:{destination,reference:saved.reference,researchStatus:'complete'}});
    findings.push(finding);
  }
  const input={question:'Question',scope:'Sample',questions:[],doneWhen:'Sample',findings,gaps:[]};
  return {input,run:()=>consolidate({input,ctx,root,destination,catalog:new Catalog({version:1,sources:[]}),current:()=>true})};
}
test('a large summary may cite any earlier worker brief of the branch, with many findings and citations',async t=>{
  const {brief,evidence}=await (await manyBriefs(t)).run();
  assert.equal(brief.findings.length,60);
  assert.equal(evidence.length,60);
  assert.ok(brief.findings.every((f,i)=>f.citations.length===8&&f.citations.every(c=>c.locator===`https://example.invalid/${i}`)));
});
test('one wrong citation in a large summary is named alone, with what to do: the other 479 stand as they are',async t=>{
  const {input,run}=await manyBriefs(t);
  const [changed,long,foreign]=[input.findings[17].citations[3],input.findings[30].citations[0],input.findings[41].citations[7]];
  changed.quote='Round 17 line 4 of another page.';
  long.quote='word '.repeat(300);
  foreign.sourceId='somewhere-else';
  input.findings[50].citations.push(null);
  const named=await run().then(()=>assert.fail('accepted'),error=>{const {others=[],...first}=briefCorrection(error);return [first,...others];});
  assert.deepEqual(named.map(({field,code})=>[field,code]),[
    ['findings[17].citations[3].quote','WORKER_CITATION'],['findings[30].citations[0].quote','WORKER_CITATION'],
    ['findings[41].citations[7].sourceId','SOURCE_UNKNOWN'],['findings[50].citations[8]','CITATION_OBJECT']]);
  assert.match(named[0].message,/earlier Scout brief.*sourceId, start, end and quote exactly/);
  changed.quote='Round 17 line 4 of the page.';long.quote='Round 30 line 1 of the page.';foreign.sourceId='page-41';input.findings[50].citations.pop();
  assert.equal((await run()).brief.findings.length,60);
});
test('a source that this session holds itself may be cited at any place, also when a worker cited it elsewhere',async t=>{
  const f=await scenario(t);
  const text='This sample runs offline.\nIt keeps records for 37 days.';
  const shared={...f.source,id:'handbook',text,sha256:digest(text)},cite=(start,quote)=>({sourceId:'handbook',start,end:start,quote});
  const brief=(...citations)=>({question:'Question',scope:'Sample',questions:[],doneWhen:'Sample',gaps:[],
    findings:citations.map(citation=>({claim:'Known',status:'supported',reason:'Source',citations:[citation]}))});
  const catalog=new Catalog({version:1,sources:[shared]}),destination=await destinationIdentity(f.ctx),root=join(f.saved.path,'../..');
  const saved=await new BriefStore(root).save('owner',validateBrief(brief(cite(1,'runs offline')),catalog));
  f.entries.push({type:'custom',customType:'scout-worker-brief-v2',data:{destination,reference:saved.reference,researchStatus:'complete'}});
  const run=input=>consolidate({input,ctx:f.ctx,root,destination,catalog,current:()=>true});
  const {brief:done}=await run(brief(f.citation,cite(2,'37 days')));
  assert.deepEqual(done.findings.map(finding=>finding.citations[0].quote),[f.source.text,'37 days']);
  await assert.rejects(run(brief(f.citation,cite(2,'38 days'))),error=>{
    assert.deepEqual([briefCorrection(error).code,briefCorrection(error).field],['QUOTE_NOT_EXACT','findings[1].citations[0].quote']);
    return true;
  });
});
