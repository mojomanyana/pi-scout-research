import assert from 'node:assert/strict';
import test from 'node:test';
import { researchQueue, researchLimits } from '../extension/research-control.mjs';

const usage = n => ({ input: n-4, output: 3, cacheRead: 1, cacheWrite:0, totalTokens:n, cost:{total:0.25} });
function harness(env = {}) {
  let id = 1, active = 0, peak = 0;
  const order = [];
  const schedule = researchQueue();
  const ctx = { model: {id:'stub'}, sessionManager:{getBranch:()=>[{type:'message',id:String(id),message:{role:'user'}}]} };
  function send(question, options = {}) {
    return schedule({ctx, owner:{sessionId:'fixture',generation:0,current:()=>true},env,
      args:{question,scope:options.scope ?? 'fixture'},signal:options.signal},async meter => {
      order.push(question);
      peak = Math.max(peak, ++active);
      try {
        if (options.pause) await options.pause;
        if (options.fail) throw Error('test failure');
        for (const sample of options.samples ?? [usage(25)]) {
          try { await meter.invoke(async () => ({usage:sample})); }
          catch { return {isError:true, details:{},content:[]}; }
        }
        return {details:{briefReference:{}},content:[{type:'text',text:'saved'}]};
      } finally {active--;}
    });
  }
  return {send,order,next:()=>id++,peak:()=>peak};
}

test('parallel submissions settle serially, reject unverifiable duplicates and reset on new user',async()=>{
  const h=harness({PI_SCOUT_MAX_SEARCHES:'4'});
  const out=await Promise.all(['a','b','b','c','d','e'].map(q=>h.send(q)));
  assert.equal(h.peak(),1);
  assert.deepEqual(h.order,['a','b','c','d']);
  assert.equal(out[2].details.stopped,'unavailable');
  assert.equal(out[2].details.reusedReference,undefined);
  assert.equal(out[2].usage,undefined);
  assert.equal(out[5].details.stopped,'searches');
  h.next();
  assert.equal((await h.send('a')).details.researchBudget.searches,1);
  assert.equal((await h.send('a',{scope:'new scope'})).details.researchBudget.searches,2);
});
test('aborted tickets and stale requests never dispatch; failure releases the next ticket',async()=>{
  const h=harness();
  const gate=Promise.withResolvers(), abort=new AbortController();
  const one=h.send('a',{pause:gate.promise});
  await Promise.resolve();
  const queued=h.send('b',{signal:abort.signal});
  const stale=h.send('c');
  abort.abort();
  await assert.rejects(queued,{name:'AbortError'});
  h.next(); gate.resolve(); await one;
  await assert.rejects(stale,/changed while queued/);
  await assert.rejects(h.send('d',{fail:true}),/test failure/);
  await h.send('e');assert.deepEqual(h.order,['a','d','e']);
});
test('check usage before starting another provider call, keep spend through a failure',async()=>{
  const h=harness({PI_SCOUT_MAX_TOKENS:'49'});
  const out=await h.send('research',{samples:[usage(25),usage(30),usage(10)]});
  assert.equal(out.details.stopped,'tokens');
  assert.equal(out.usage.totalTokens,55);
  assert.equal(out.usage.cost.total,0.5);
  assert.equal(out.details.scoutUsage.calls.started,2);
  assert.equal((await h.send('another')).details.stopped,'tokens');
  assert.deepEqual(h.order,['research']);
  const other=harness({PI_SCOUT_MAX_CALLS:'1'});
  const response=await other.send('test',{samples:[undefined,usage(10)]});
  assert.equal(response.details.stopped,'calls');
  assert.equal(response.details.scoutUsage.unpricedCalls,1);
  assert.equal(response.details.scoutUsage.calls.unmeasured,1);
  assert.equal(response.usage.cost.totalFromProvider,undefined);
});
test('zero disables research and invalid configuration refuses new work',async()=>{
  assert.throws(()=>researchLimits({PI_SCOUT_MAX_CALLS:'bad'}),/PI_SCOUT_MAX_CALLS/);
  assert.equal((await harness({PI_SCOUT_MAX_SEARCHES:'0'}).send('none')).details.workerStarted,false);
  const free=usage(7);free.cost={total:0,totalFromProvider:true};
  const result=await harness().send('research',{samples:[free]});
  assert.equal(result.usage.cost.totalFromProvider,true);
  assert.equal(result.details.scoutUsage.unpricedCalls,0);
});
