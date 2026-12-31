import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { digest } from '../lib/catalog.mjs';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { researchQueue, providerMeter } from '../extension/research-control.mjs';
import { compareSources, preserveComparison } from '../extension/refresh.mjs';
import { BriefStore } from '../lib/brief.mjs';
import { destinationIdentity } from '../lib/brief-reference.mjs';

const usage=n=>({input:n-5,output:4,cacheRead:1,cacheWrite:0,totalTokens:n,cost:{total:0.1}});
const model={provider:'demo',id:'example',api:'offline',baseUrl:'https://example.invalid',maxTokens:4096};
const context={messages:[{role:'user',content:'example'.repeat(200)}]};
function flow(env={},root){
 let generation=0, next=0,current=true;
 const branch=[],pi=new EventEmitter(),started=[],schedule=researchQueue(pi);
 pi.events=new EventEmitter();
 const ctx={model:{...model},cwd:'/work',modelRegistry:{getApiKeyAndHeaders:async()=>({ok:true})},sessionManager:{getBranch:()=>branch}};
 const steer=()=>branch.push({id:'m'+(++next),type:'message',message:{role:'user'}});
 function begin(){steer();pi.emit('agent_start',{},ctx);}
 function end(){pi.emit('agent_settled',{},ctx)}
 function send(question,body,custom={}){
   const args={question,scope:'document',...custom};
   return schedule({ctx,owner:{sessionId:'example-session',generation,current:()=>current},args,env,briefRoot:root},async (meter,open)=>{
    started.push(question);
    if(body)return body(meter,args,open);
    await meter.invoke(async()=>({usage:usage(875)}));return {content:[],details:{}};
   });
 }
 return {pi,ctx,branch,started,begin,end,steer,send,revoke:()=>{current=false},switch:()=>{generation++;branch.length=0;steer()}};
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
 const changed=await f.send('one',start,input);assert(!changed.details.reusedReference);
 assert.equal(changed.details.stopped,'unavailable');assert.equal(f.started.length,2);
 await f.send('two',run,input);
 f.ctx.modelRegistry.getApiKeyAndHeaders=async()=>({ok:true,baseUrl:'https://different.invalid'});
 const moved=await f.send('two',start,input);
 assert.equal(moved.details.reusedReference,undefined);assert.equal(moved.details.stopped,'unavailable');assert.equal(f.started.length,3);
 await f.send('three',run,input);f.branch.pop();
 const revoked=await f.send('three',start,input);
 assert.equal(revoked.details.reusedReference,undefined);assert.equal(revoked.details.stopped,'unavailable');assert.equal(f.started.length,4);
 f.end();f.begin();await f.send('three',start,input);assert.equal(f.started.length,5);
});

test('parallel planning holds in-flight capacity once and releases it after settlement',async()=>{
 const state={searches:1,calls:0,tokens:0},limits={calls:5,tokens:7000,searches:2};
 const a=providerMeter(state,limits),b=providerMeter(state,limits),gate=Promise.withResolvers();
 let started=0;
 const queued=a.invoke(async()=>{started++;await gate.promise;return {usage:usage(411)}} ,{context,model});
 try{
  await assert.rejects(b.invoke(async()=>{started++;return {usage:usage(905)}},{context,model}),/limit reached/);
  assert.equal(started,1);
  assert.equal(state.tokens,0);
 }finally{gate.resolve();await queued}
 assert.equal(state.tokens,411);
 const retry=providerMeter(state,limits);
 await retry.invoke(async()=>({usage:usage(355)}),{context,model});
 assert.deepEqual([state.tokens,state.calls],[766,2]);
 assert.equal(retry.limit(),undefined);
});
test('provider attribution requires every component to be explicit, including nonzero charges',async()=>{
 for(const [first,second,expected] of [[true,true,true],[true,false,false],[false,true,false]]){
  const meter=providerMeter({searches:1,calls:0,tokens:0},{searches:4,calls:4,tokens:60000});
  for (const billed of [first,second])
   await meter.invoke(async()=>({usage:{...usage(12),cost:{total:0.2,totalFromProvider:billed}}}),{context,model});
  const result=meter.finish({content:[],details:{}});
  assert.equal(result.usage.cost.total,0.4);
  assert.equal(!!result.usage.cost.totalFromProvider,expected);
 }
});

async function comparison(t){
 const root=await mkdtemp(join(tmpdir(),'scout-refresh-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const f=flow({PI_SCOUT_MAX_SEARCHES:'2'},root);f.begin();
 const urls=['https://alpha.example/','https://beta.example/','https://third.example/'];
 let first;
 const cite=(i,version)=>({locator:urls[i],sha256:version.repeat(64),start:1,end:1,quote:'one line',retrievedAt:'2026-01-01T00:00:00Z'});
 const finding=(...citations)=>({status:'supported',claim:'PRIVATE PHRASE',citations});
 const run=async (meter,args,open)=>{
   await meter.invoke(async()=>({usage:usage(200)}),{context,model});
   const {brief,status}=preserveComparison({status:'complete',brief:{question:args.question,scope:args.scope,gaps:[],
    findings:args.refresh ? [finding(cite(0,'d')),finding(cite(1,'b'))] :
      [finding(cite(0,'a')),finding(cite(1,'b')),finding(cite(2,'c')),finding(cite(0,'a'),cite(2,'c'))]}},open);
   const saved=await new BriefStore(root).save('example-session',brief);
   first??=saved;
   f.branch.push({type:'custom',customType:'scout-worker-brief-v2',data:{reference:saved.reference,destination:await destinationIdentity(f.ctx)}});
   return {details:{briefReference:saved.reference,researchStatus:status},content:[]};
 };
 const refresh={sourceUrls:urls.slice(0,2),refresh:true};
 await f.send('compare',run,{sourceUrls:urls});
 return {f,refresh,urls,run,first};
}

async function fromBookie(t) {
 const { f, refresh, run, first } = await comparison(t);
 f.end();f.switch();f.begin();
 f.ctx.sessionManager.getSessionId=()=> 'example-session';
 f.ctx.cwd=process.cwd();
 const id='sha256:'+'7'.repeat(64);
 const body={...JSON.parse(await readFile(first.path,'utf8')),version:1,gaps:['EARLIER GAP']};
 const flags={};
 f.pi.events.on('principal:work-view:v1', req=>{
  if (req.researchRegistration!==id || flags.noOwner) return;
  req.reply(async()=>!flags.held);
  if(flags.duplicate)req.reply(async()=>true);
 });
 const reads=[];
 f.pi.events.on('bookie:resolve:v1',req=>{
  const {version,sessionId,cwd,requestId}=req;
  const {offset:from=0,...reference}=req.reference;
  assert.deepEqual(reference,{kind:'producer',registrationId:id,part:'brief'});
  assert.ok(!('authorizeBody' in req));
  reads.push(from);
  // Bookie refuses to hand out more than this in one read, and names the whole brief with every part.
  if(req.maxBytes>24000)return req.reply({version,sessionId,cwd,requestId,ok:false});
  const text=Buffer.from(JSON.stringify(body));
  let end=Math.min(from+req.maxBytes,text.length);
  while(end<text.length&&(text[end]&0xc0)===0x80)end--;
  const source={kind:'bookie-producer',registrationId:id,part:'brief',producer:'pi-scout-research',approval:false,
    bytes:text.length,sourceHash:digest(text),...flags.source};
  req.reply({version,sessionId,cwd,requestId,ok:!flags.denied,
    result:{status:'resolved',references:[source],excerpt:text.subarray(from,end).toString(),untrusted:true,complete:!from&&end===text.length,
      offset:from,nextOffset:end<text.length?end:null,truncated:end<text.length,...flags.result,...(from?flags.later:{})},
    assertCurrent:async()=>{if(flags.revoked)throw Error('access was withdrawn');},...flags.reply});
 });
 return {f,flags,run,body,reads,refresh:{...refresh,refreshFrom:id}};
}
test('one explicit Bookie recheck crosses restart without sending history, repeating the charge or closing a gap',async t=>{
 const {f,refresh,run}=await fromBookie(t);
 const r=await f.send('compare',run,refresh);
 assert.deepEqual(r.details.refresh,{changed:[1,4],unchanged:[2],unavailable:[],outside:[3],semanticApproval:false});
 assert.equal(r.details.researchStatus,'incomplete');
 assert.equal(r.details.researchBudget.searches,1);
 assert.equal(r.details.researchBudget.calls,1);
 assert.doesNotMatch(JSON.stringify(r),/PRIVATE PHRASE|EARLIER GAP|sha256:777/);
 assert.equal((await f.send('compare',run,refresh)).details.stopped,'superseded');
 assert.equal((await f.send('compare',run,{sourceUrls:refresh.sourceUrls})).details.stopped,'duplicate');
 assert.equal(f.started.length,2);
});
test('a long earlier brief is read from Bookie in parts that Bookie accepts, and compared with all its findings',async t=>{
 const {f,flags,run,body,reads,refresh}=await fromBookie(t);
 const kept=body.findings.length;
 body.findings.push(...Array.from({length:300},(_,i)=>({...body.findings[2],claim:'Längerer Befund '+i+' '+'é'.repeat(400)})));
 body.gaps.push('G'.repeat(30000));
 const bytes=Buffer.byteLength(JSON.stringify(body));
 assert.ok(bytes>10*24000);
 // A part that belongs to another text, or that does not lead on, spends nothing.
 for(const later of [{references:[]},{offset:1},{nextOffset:24000},{excerpt:''},{excerpt:'x'}]){
  Object.assign(flags,{later});
  const r=await f.send('compare',run,refresh);
  assert.equal(r.details.stopped,'unavailable',JSON.stringify(later));
  assert.equal(r.details.researchBudget.searches,0);
  delete flags.later;
 }
 reads.length=0;
 const r=await f.send('compare',run,refresh);
 assert.deepEqual(reads.slice(0,2),[0,24000]);
 assert.equal(reads.length,Math.ceil(bytes/24000));
 assert.deepEqual(r.details.refresh.changed,[1,4]);
 assert.deepEqual(r.details.refresh.outside,[3,...Array.from({length:300},(_,i)=>kept+i+1)]);
 assert.equal(r.details.researchBudget.searches,1);
});
test('missing or ambiguous selection, wrong link, unauthorized task, missing coverage and stale reads spend nothing',async t=>{
 const {f,flags,run,refresh}=await fromBookie(t);
 for(const [bad,change] of [
  [{noOwner:true}], [{duplicate:true}], [{held:true}], [{denied:true}], [{revoked:true}],
  [{source:{part:'manifest'}}], [{source:{producer:'pi-daddy'}}], [{source:{approval:true}}],
  [{source:{registrationId:'sha256:'+'8'.repeat(64)}}], [{source:{sourceHash:'f'.repeat(64)}}],
  [{result:{complete:false}}], [{result:{truncated:true}}], [{reply:{sessionId:'other'}}],
  [{},{scope:'other'}], [{},{question:'other'}], [{},{refresh:false}], [{},{refreshFrom:'invalid'}],
  [{},{sourceUrls:['https://unknown.example/']}], [{},{sourceUrls:[]}]
 ]){
  Object.assign(flags,bad);
  const r=await f.send('compare',run,{...refresh,...change});
  assert.equal(r.details.stopped,'unavailable',JSON.stringify([bad,change]));
  assert.equal(r.details.researchBudget.searches,0);
  assert.equal(r.details.researchBudget.calls,0);
  for(const key of Object.keys(flags))delete flags[key];
 }
 assert.equal(f.started.length,1);
});
test('withdrawn research access or a held step during a recheck withholds the comparison and retains charges',async t=>{
 for(const key of ['revoked','held']){
  const {f,flags,run,refresh}=await fromBookie(t);
  const r=await f.send('compare',async(...inputs)=>{const out=await run(...inputs);flags[key]=true;return out;},refresh);
  assert.equal(r.details.outputWithheld,true);
  assert.equal(r.details.refresh,undefined);
  assert.equal(r.details.researchBudget.searches,1);
  assert.equal(r.details.researchBudget.calls,1);
  assert.equal((await f.send('compare',run,refresh)).details.stopped,'superseded');
 }
});

test('targeted refresh reopens just the earlier findings that depend on changed evidence',async t=>{
 const {f,refresh,urls,run}=await comparison(t);
 const newer=await f.send('compare',run,refresh);
 assert.deepEqual(newer.details.refresh,{changed:[1,4],unchanged:[2],unavailable:[],outside:[3],semanticApproval:false});
 assert.doesNotMatch(JSON.stringify(newer),/PRIVATE PHRASE/);
 assert.deepEqual([newer.details.researchBudget.searches,newer.details.researchBudget.tokens],[2,400]);
 assert.equal(newer.details.scoutUsage.calls.started,1);
 const older=await f.send('compare',run,{sourceUrls:urls});
 assert.equal(older.details.reusedReference,undefined);
 assert.equal(older.details.stopped,'superseded');
 assert.equal(f.started.length,2);
 const latest=await f.send('compare',run,{sourceUrls:refresh.sourceUrls});
 assert.equal(latest.details.stopped,'duplicate');assert.equal(latest.details.reusedStatus,'incomplete');
});
test('a missing, corrupt, revoked, mismatched or ambiguous baseline cannot trigger a paid refresh or leak a pointer',async t=>{
 for(const fault of ['missing','corrupt','permission','scope','other','ambiguous']){
   const {f,refresh,run,first,urls}=await comparison(t);
   if(fault==='missing')await rm(first.path);
   if(fault==='corrupt')await writeFile(first.path,'{}');
   if(fault==='permission')f.branch.pop();
   if(fault==='scope')refresh.scope='a different subject';
   if(fault==='other')refresh.sourceUrls=['https://other.example/'];
   if(fault==='ambiguous'){
     await f.send('compare',run,{sourceUrls:urls.toReversed()});
   }
   const count=f.started.length,blocked=await f.send('compare',run,refresh);
   assert.equal(blocked.details.stopped,'unavailable',fault);
   assert.equal(blocked.usage,undefined);
   assert.equal(f.started.length,count);
   assert.doesNotMatch(JSON.stringify(blocked),/PRIVATE PHRASE|research-brief|sha256/);
 }
});

test('permission loss during a recheck withholds the comparison without losing its charges',async t=>{
 for(const fault of ['baseline','owner','target','steer']){
  const {f,refresh,run}=await comparison(t);
  const result=await f.send('compare',async(meter,args,needsReview)=>{
    const answer=await run(meter,args,needsReview);
    answer.content.push({type:'text',text:'PRIVATE PHRASE'});
    if(fault==='baseline')f.branch.splice(1,1);
    if(fault==='owner')f.revoke();
    if(fault==='target')f.ctx.modelRegistry.getApiKeyAndHeaders=async()=>({ok:true,baseUrl:'https://other.invalid'});
    if(fault==='steer')f.steer();
    return answer;
  },refresh);
  assert.equal(result.details.outputWithheld,true,fault);
  assert.equal(result.details.scoutUsage.tokens.totalTokens,200);
  assert.equal(result.details.researchBudget.tokens,400);
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE PHRASE|sha256|research-brief/);
 }
});

test('refreshing one page leaves the other pages independently checkable within the same investigation',async t=>{
 const root=await mkdtemp(join(tmpdir(),'scout-disjoint-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const f=flow({PI_SCOUT_MAX_SEARCHES:'3'},root);f.begin();
 const pages=['https://alpha.example/','https://beta.example/'];
 const run=async(meter,args)=>{
   const findings=args.sourceUrls.map(locator=>({status:'supported',citations:[{locator,sha256:'d'.repeat(64),start:1,end:1,quote:'one line'}]}));
   const saved=await new BriefStore(root).save('example-session',{question:args.question,scope:args.scope,findings,gaps:[]});
   f.branch.push({type:'custom',customType:'scout-worker-brief-v2',data:{reference:saved.reference,destination:await destinationIdentity(f.ctx)}});
   return {details:{briefReference:saved.reference,researchStatus:'complete'},content:[]};
 };
 await f.send('pages',run,{sourceUrls:pages});
 for (const [n,url] of pages.entries()){
   const checked=await f.send('pages',run,{sourceUrls:[url],refresh:true});
   assert.deepEqual(checked.details.refresh?.unchanged,[n+1]);
 }
 assert.equal(f.started.length,3);
});

test('a comparison keeps its reminder however many gaps the brief already has',()=>{
 const gaps=Array.from({length:120},(_,i)=>'Gap '+i);
 const once=preserveComparison({status:'complete',brief:{findings:[],gaps}},()=>true);
 assert.equal(once.status,'incomplete');
 assert.deepEqual(once.brief.gaps.slice(0,120),gaps);
 assert.match(once.brief.gaps.at(-1),/Check the earlier comparison/);
 assert.equal(preserveComparison(once,()=>true).brief.gaps.length,121);
});

test('one snapshot cannot stand in for every quoted passage or an unreviewed co-source',()=>{
 const [one,two]=['https://one.example/','https://two.example/'];
 const cite={locator:one,sha256:'a'.repeat(64),sourceId:'p1',start:1,end:1,quote:'First line'};
 const second={...cite,start:2,end:2,quote:'Second line'};
 const finding=(...citations)=>({status:'supported',citations});
 const args={question:'Which procedure?',scope:'public',sourceUrls:[one]};
 const before={...args,findings:[finding(cite),finding(second),finding(cite,second),
   finding(cite,{...cite,locator:two}),finding({...cite,start:3,end:3}),finding({...cite,quote:'First'}),
   finding({...cite,quote:undefined})]};
 const after={...args,findings:[finding({...cite,sourceId:'p7',retrievedAt:'2026-04-01'})]};
 const diff=compareSources(args,before,after);
 assert.deepEqual(diff,{changed:[2,3,5,6],unchanged:[1],unavailable:[7],outside:[4],semanticApproval:false});
 assert.doesNotMatch(JSON.stringify(diff),/First|Second|example/);
});
