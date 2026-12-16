import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { Catalog, digest } from '../lib/catalog.mjs';
import { BriefStore, validateBrief } from '../lib/brief.mjs';
import { destinationIdentity } from '../lib/brief-reference.mjs';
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
