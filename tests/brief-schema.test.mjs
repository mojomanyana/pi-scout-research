import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { digest } from '../lib/catalog.mjs';
import { start } from './pi-session-fixture.mjs';

// research_brief declares only the brief's shape to the model. Every rule is
// enforced by validateBrief at save time. These checks run through a real Pi session, so they cover
// whatever Pi's own argument validation does or does not reject before Scout's runtime check.
const enabled = { skip: !process.env.SCOUT_PI_SDK_ROOT && 'Requires existing Pi SDK' };
const text = 'Every control has a visible label.\nKeyboard order remains a separate question.';
const source = { id: 'forms', title: 'Form guidance', locator: 'fixture:forms', retrievedAt: '2026-11-30T00:00:00Z', text, sha256: digest(text) };
const citation = () => ({ sourceId: 'forms', start: 1, end: 1, quote: 'Every control has a visible label.' });
const finding = () => ({ claim: 'Controls need visible labels.', status: 'supported', reason: 'The source states it.', citations: [citation()] });
const valid = () => ({ question: 'How are controls labelled?', scope: 'The supplied catalog source only.', questions: [],
  doneWhen: 'Supported guidance and gaps are stated.', findings: [finding()], gaps: [] });
const change = edit => { const brief = valid(); edit(brief); return brief; };

async function save(t, briefs) {
  const { session } = await start(t, index => index < briefs.length ? { name: 'research_brief', arguments: briefs[index] } : undefined,
    root => {
      const file = join(root, 'catalog.json');
      writeFileSync(file, JSON.stringify({ version: 1, sources: [source] }));
      return { PI_SCOUT_CATALOG: file };
    });
  await session.prompt('Research how the form labels its controls, then save the brief.');
  return session.messages.filter(message => message.role === 'toolResult' && message.toolName === 'research_brief')
    .map(message => ({ isError: message.isError === true, text: message.content.map(part => part.text ?? '').join('') }));
}

const keywords = value => JSON.stringify(value).match(/"(?:minLength|maxLength|maxItems|minimum)"/g) ?? [];

test('research_brief declares a compact shape: no repeated limits, a closed status set and a size budget', enabled, async t => {
  const { session } = await start(t);
  const tool = session.getAllTools().find(item => item.name === 'research_brief');
  const { findings } = tool.parameters.properties;
  assert.deepEqual(keywords(tool.parameters), [], 'limits belong to validateBrief, not the declared schema');
  assert.deepEqual(findings.items.properties.status.enum, ['supported', 'conflicting', 'unverified']);
  assert.deepEqual(findings.items.required, ['claim', 'status', 'reason', 'citations']);
  assert.deepEqual(findings.items.properties.citations.items.required, ['sourceId', 'start', 'end', 'quote']);
  assert.deepEqual(tool.description.match(/\d+/g), ['25'], 'only the length of a quote is limited');
  // The declaration was 1,525 characters (findings 753) with limits in the schema, 1,166 (459) without.
  const size = JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }).length;
  assert.ok(size <= 1250, `research_brief declaration grew to ${size} characters`);
});

test('every rule that the research_brief schema does not declare is checked at save time and names the field to fix', enabled, async t => {
  const long = length => 'x'.repeat(length);
  const cases = [
    [change(b => { b.findings[0].claim = ''; }), /findings\[0\]\.claim: .*nonempty/],
    [change(b => { b.findings[0].note = 'extra'; }), /findings\[0\]: Remove fields/],
    [change(b => { b.findings[0].citations[0].locator = 'https://example.invalid/'; }), /findings\[0\]\.citations\[0\]: Remove fields/],
    [change(b => { b.findings[0].citations[0].start = 0; }), /citations\[0\]\.lines: /],
    [change(b => { b.findings[0].citations[0].sourceId = long(65); }), /citations\[0\]\.sourceId: /],
    [change(b => { b.findings[0].citations[0].quote = long(1001); }), /citations\[0\]\.quote: .*1000/],
    [change(b => { b.findings[0].citations[0].quote = 'word '.repeat(26); }), /citations\[0\]\.quote: .*25 words/],
    [change(b => { b.findings[0].status = 'approved'; }), /status/],
  ];
  const results = await save(t, [...cases.map(([brief]) => brief), valid()]);
  assert.equal(results.length, cases.length + 1);
  cases.forEach(([, expected], index) => {
    assert.equal(results[index].isError, true, `case ${index} must be refused`);
    assert.match(results[index].text, expected, `case ${index}`);
  });
  assert.equal(results.at(-1).isError, false, results.at(-1).text);
  assert.match(results.at(-1).text, /"saved":true/);
});

test('a refused draft and a wrong read stay in view with their reasons: the model corrects them instead of writing all of it again', enabled, async t => {
  const wrong = change(b => { b.findings[0].citations[0].quote = 'Every control has no label.'; });
  const calls = [{ name: 'research_brief', arguments: wrong }, { name: 'research_read', arguments: { sourceId: 'forms', start: 1, end: 2, offset: 5000 } }];
  const { session, requests } = await start(t, index => calls[index], root => {
    const file = join(root, 'catalog.json');
    writeFileSync(file, JSON.stringify({ version: 1, sources: [source] }));
    return { PI_SCOUT_CATALOG: file };
  });
  await session.prompt('Research how the form labels its controls, then save the brief.');
  for (const [index, said] of [/findings\[0\]\.citations\[0\]\.quote: The quote is not an exact excerpt/, /offset: Use the nextOffset/].entries()) {
    const [call, refused] = requests[index + 1].messages.slice(-2);
    assert.deepEqual(call.content[0].arguments, calls[index].arguments);
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, said);
  }
});

test('a long brief is saved whole through a real Pi session and read back in parts that say how to go on', enabled, async t => {
  // Ten times the old counts and lengths, more than ten times the old size.
  const brief = change(b => {
    b.question += ' ' + 'q'.repeat(40000);
    b.scope += ' ' + 's'.repeat(40000);
    b.questions = Array(120).fill('Which control?');
    b.gaps = Array(120).fill('g'.repeat(300));
    b.findings = Array.from({ length: 200 }, (_, i) => ({ ...finding(), claim: `Claim ${i}: ` + 'é'.repeat(300), reason: 'r'.repeat(300), citations: Array.from({ length: 6 }, citation) }));
    b.findings[0].claim = 'c'.repeat(16000);
    b.findings[1].reason = 'r'.repeat(12000);
    b.findings[2].citations[0].end = 900;
  });
  let reference, offset, text = '', reads = 0;
  const { session } = await start(t, (index, context) => {
    if (index === 0) return { name: 'research_brief', arguments: brief };
    const last = context.messages.findLast(message => message.role === 'toolResult');
    const value = JSON.parse(last.content[0].text);
    if (index === 1) ({ reference } = value);
    else {
      reads++;
      text += value.excerpt;
      offset = value.nextOffset;
      if (offset === null) { assert.equal(value.note, undefined); return undefined; }
      assert.match(value.note, new RegExp(`${offset} of ${reference.bytes} bytes.*offset ${offset}\\b`));
      assert.ok(Buffer.byteLength(value.excerpt) <= (index === 2 ? 24000 : 48000));
    }
    // The first part has the usual size. After that the model asks for far more than one read may give.
    return { name: 'scout_brief_read', arguments: { reference, ...(index > 1 ? { offset, maxBytes: 5000000 } : {}) } };
  }, root => {
    const file = join(root, 'catalog.json');
    writeFileSync(file, JSON.stringify({ version: 1, sources: [source] }));
    return { PI_SCOUT_CATALOG: file };
  });
  await session.prompt('Research how the form labels its controls, then save the brief.');
  assert.ok(reference.bytes > 10 * 24000, String(reference.bytes));
  assert.equal(reads, 1 + Math.ceil((reference.bytes - 24000) / 48000));
  const saved = JSON.parse(text);
  assert.equal(saved.question, brief.question);
  assert.deepEqual(saved.findings.map(f => [f.claim, f.reason, f.citations.length]), brief.findings.map(f => [f.claim, f.reason, f.citations.length]));
  assert.deepEqual([saved.questions, saved.gaps], [brief.questions, brief.gaps]);
});
