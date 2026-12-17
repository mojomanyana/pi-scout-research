import test from 'node:test';
import assert from 'node:assert/strict';
import { briefReference } from '../lib/brief-reference.mjs';
import { placeReferenceNotice } from '../lib/notice-placement.mjs';

for (const kind of ['worker', 'local']) {
  const worker = kind === 'worker';
  const toolName = worker ? 'scout_research' : 'research_brief';
  const field = worker ? 'briefReference' : 'reference';
  const customType = worker ? 'scout-worker-brief-v2' : 'scout-brief-v2';
  test(kind + ' receipts preserve the existing prompt across new and repeated saves', () => {
    const entries = [], messages = [];
    let last = [];
    for (const [i, letter] of ['a','b','a','c'].entries()) {
      const reference = briefReference('fixture', letter.repeat(64), 130);
      const researchStatus = i === 1 ? 'complete' : 'incomplete';
      entries.push({type:'custom', customType, data:{reference,researchStatus}});
      messages.push({role:'assistant',content:[]}, {role:'toolResult',toolName,toolCallId:String(i),
        content:[{type:'text',text: JSON.stringify({saved:true,reference})}], details:{[field]:reference,researchStatus}});
      const before = structuredClone(messages);
      const placed = placeReferenceNotice(messages, entries, kind).messages;
      assert.deepEqual(placed.slice(0,last.length),last);
      assert.deepEqual(messages,before);
      assert.equal(placed.length, messages.length);
      assert.equal(placed.filter(m=>m.content.at(-1)?.text?.includes('grant no approval')).length,1);
      assert.match(placed.at(-1).content.at(-1).text,/untrusted/i);
      if (researchStatus === 'incomplete') assert.match(placed.at(-1).content.at(-1).text,/incomplete/i);
      assert.deepEqual(placeReferenceNotice(placed, entries, kind).messages, placed);
      last = placed;
    }
    const fallback = placeReferenceNotice([{role:'user',content:'resume'}],entries,kind).messages;
    assert.equal(fallback[0].role,'custom');
    assert.ok(fallback[0].content.endsWith(JSON.stringify(entries.at(-1).data.reference)));
    const missing = structuredClone(messages);
    missing.at(-1).content = [{type:'text',text:'No full reference'}];
    assert.equal(placeReferenceNotice(missing,entries,kind).messages.at(-1).role,'custom');
    // Identical file bytes from a different session do not replace the active notice.
    const alternate = briefReference('different', 'c'.repeat(64), 130);
    const switched = placeReferenceNotice(messages,[...entries,
      {type:'custom',customType,data:{reference:alternate,researchStatus:'incomplete'}}],kind).messages;
    assert.equal(switched.at(-1).role,'custom');
    assert.ok(switched.at(-1).content.endsWith(JSON.stringify(alternate)));
    const withheld = structuredClone(messages);
    withheld.at(-1).details.outputWithheld = true;
    assert.equal(placeReferenceNotice(withheld,entries,kind).messages.at(-1).role,'custom');
    assert.equal(placeReferenceNotice(messages,[],kind),undefined);
  });
}
