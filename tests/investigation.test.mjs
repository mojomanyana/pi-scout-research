import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { researchQueue, providerMeter } from '../extension/research-control.mjs';
import { BriefStore } from '../lib/brief.mjs';
import { destinationIdentity } from '../lib/brief-reference.mjs';

const usage=n=>({input:n-5,output:4,cacheRead:1,cacheWrite:0,totalTokens:n,cost:{total:0.1}});
const model={provider:'demo',id:'example',api:'offline',baseUrl:'https://example.invalid',maxTokens:4096};
const context={messages:[{role:'user',content:'example'.repeat(200)}]};
function flow(env={},root){
 let generation=0, next=0,current=true;
 const branch=[],pi=new EventEmitter(),started=[],schedule=researchQueue(pi);
 const ctx={model:{...model},cwd:'/work',modelRegistry:{getApiKeyAndHeaders:async()=>({ok:true})},sessionManager:{getBranch:()=>branch}};
 const steer=()=>branch.push({id:'m'+(++next),type:'message',message:{role:'user'}});
 function begin(){steer();pi.emit('agent_start',{},ctx);}
 function end(){pi.emit('agent_settled',{},ctx)}
 function send(question,body,custom={}){
   const args={question,scope:'document',...custom};
   return schedule({ctx,owner:{sessionId:'example-session',generation,current:()=>current},args,env,briefRoot:root},async meter=>{
    started.push(question);
    if(body)return body(meter,args);
    await meter.invoke(async()=>({usage:usage(875)}));return {content:[],details:{}};
   });
 }
 return {ctx,branch,started,begin,end,steer,send,revoke:()=>{current=false},switch:()=>{generation++;branch.length=0;steer()}};
}

test('steering in a running investigation cannot refresh limits; a settled new question gets its allowance',async()=>{
 const f=flow({PI_SCOUT_MAX_SEARCHES:'2'});f.begin();
 await f.send('one');f.steer();
 const second=await f.send('two');
 assert.deepEqual([second.details.researchBudget.searches,second.details.researchBudget.calls,second.details.researchBudget.tokens],[2,2,1750]);
 assert.equal(second.usage.totalTokens,875);
 f.steer();assert.equal((await f.send('three')).details.stopped,'searches');
 assert.deepEqual(f.started,['one','two']);f.end();f.begin();
 assert.equal((await f.send('three')).details.researchBudget.searches,1);
});
test('queued stale calls are discarded, charges remain; switching sessions separates all counters',async()=>{
 const f=flow({PI_SCOUT_MAX_CALLS:'1'});f.begin();
 const opened=Promise.withResolvers(),gate=Promise.withResolvers();
 const first=f.send('one',async meter=>{
  await meter.invoke(async()=>{opened.resolve();await gate.promise;return {usage:usage(777)}});
  return {content:[],details:{}}
 });
 await opened.promise;const later=f.send('two');f.steer();gate.resolve();await first;
 await assert.rejects(later,/changed while queued/);
 assert.equal((await f.send('three')).details.stopped,'calls');
 f.switch();assert.equal((await f.send('four')).details.researchBudget.calls,1);
});
test('before calling a provider, reserve for context and output without inventing reported usage',async()=>{
 const state={calls:8,searches:3,tokens:117000},limits={searches:4,calls:12,tokens:120000};
 const meter=providerMeter(state,limits);let calls=0;
 await assert.rejects(meter.invoke(async()=>{calls++;return {usage:usage(5000)}},{context,model}),/limit reached/);
 const result=meter.finish({details:{},content:[]});assert.equal(calls,0);assert.equal(state.tokens,117000);
 assert.equal(result.details.stopped,'tokens');assert.equal(result.details.scoutUsage.calls.started,0);
 assert.equal(result.usage,undefined);assert(result.details.researchBudget.preflight.required>3000);
 assert.equal(result.details.researchBudget.preflight.remaining,3000);
 assert.equal(providerMeter(state,limits).limit(),'tokens');
 assert.ok(!JSON.stringify(result).includes('exampleexample'));
});
test('renewable budget at a real boundary, no cache key from the parent or shared between workers',async()=>{
 const opts=[];const f=flow();f.begin();
 const run=async meter=>{
  for(let i=0;i<2;i++)await meter.invoke(async options=>{opts.push(options);return {usage:usage(850)}},{context,model});
  return {details:{},content:[]}
 };
 const prior=await f.send('alpha',run);await f.send('beta',run);
 assert.equal(prior.usage.totalTokens,1700);
 assert.match(opts[0].sessionId,/^[a-f0-9-]{36}$/);
 assert.equal(opts[0].sessionId,opts[1].sessionId);assert.notEqual(opts[0].sessionId,opts[2].sessionId);
 assert.deepEqual(Object.keys(opts[0]),['sessionId']);
 assert(!JSON.stringify(prior).includes(opts[0].sessionId));
});
test('headroom caps the requested output and detects unusually large final usage',async()=>{
 const state={calls:0,searches:1,tokens:0},limits={searches:3,calls:6,tokens:12000};
 const meter=providerMeter(state,limits);
 let room;
 await meter.invoke(async opts=>{room=opts?.maxTokens;return {usage:usage(12500)}},{context,model:{...model,maxTokens:30000}});
 assert.ok(room>=8192&&room<12000);
 const v=meter.finish({content:[],details:{}});
 assert.equal(v.details.researchBudget.overrun,500);assert.equal(v.usage.totalTokens,12500);
 assert.equal(meter.limit(),'tokens');assert.match(JSON.stringify(v.content),/exceeded/i);
});
test('unreported usage is reserved separately, provider calls do not double count',async()=>{
 const meter=providerMeter({calls:0,searches:1,tokens:0},{calls:3,tokens:6400,searches:2});
 await meter.invoke(async()=>({}),{context,model});
 await assert.rejects(meter.invoke(async()=>({usage:usage(1)}),{context,model}),/limit reached/);
 const result=meter.finish({content:[],details:{}});
 assert(result.details.researchBudget.unmeasuredReserve>4000);
 assert.equal(result.details.researchBudget.tokens,0);assert.equal(result.details.scoutUsage.calls.unmeasured,1);
});
test('reuse needs exact ordered targets, a live matching destination, original branch and unchanged bytes',async t=>{
 const root=await mkdtemp(join(tmpdir(),'scout-window-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const f=flow({PI_SCOUT_MAX_SEARCHES:'9'},root);f.begin();
 const input={sourceUrls:['https://a.example/','https://b.example/']};
 let receipt;
 const run=async(meter,args)=>{
    receipt=await new BriefStore(root).save('example-session',{question:args.question,scope:args.scope,findings:[],gaps:['unresolved']});
    const data={reference:receipt.reference,destination:await destinationIdentity(f.ctx),researchStatus:'incomplete'};
    f.branch.push({type:'custom',customType:'scout-worker-brief-v2',data});
    return {details:{briefReference:receipt.reference,researchStatus:'incomplete'},content:[]};
 };
 await f.send('one',run,input);f.steer();const second=await f.send('one',run,input);
 assert.equal(second.details.stopped,'duplicate');assert.equal(second.details.workerStarted,false);
 assert.deepEqual(second.details.reusedReference,receipt.reference);
 assert.equal(second.details.reusedStatus,'incomplete');assert.equal(second.details.researchStatus,undefined);
 assert.match(JSON.stringify(second.content),/incomplete/);assert.equal(second.usage,undefined);
 assert.equal(f.started.length,1);
 await f.send('one',run,{sourceUrls:input.sourceUrls.toReversed()});assert.equal(f.started.length,2);
 const start=async()=>({content:[],details:{}});
 await writeFile(receipt.path,'{}');
 const changed=await f.send('one',start,input);assert(!changed.details.reusedReference);assert.equal(f.started.length,3);
 await f.send('two',run,input);
 f.ctx.modelRegistry.getApiKeyAndHeaders=async()=>({ok:true,baseUrl:'https://different.invalid'});
 assert.equal((await f.send('two',start,input)).details.reusedReference,undefined);assert.equal(f.started.length,5);
 await f.send('three',run,input);f.branch.pop();
 assert.equal((await f.send('three',start,input)).details.reusedReference,undefined);assert.equal(f.started.length,7);
});
