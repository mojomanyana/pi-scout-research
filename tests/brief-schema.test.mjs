import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { digest } from '../lib/catalog.mjs';
import { start } from './pi-session-fixture.mjs';

// research_brief declares only the brief's shape to the model. Every limit the schema used to carry is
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
  assert.match(tool.description, /20 findings with 4 citations each/);
  // The declaration was 1,525 characters (findings 753) with limits in the schema, 1,166 (459) without.
  const size = JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }).length;
  assert.ok(size <= 1250, `research_brief declaration grew to ${size} characters`);
});

test('every limit removed from the research_brief schema is still refused at save time with the field to fix', enabled, async t => {
  const long = length => 'x'.repeat(length);
  const cases = [
    [change(b => { b.findings = Array.from({ length: 21 }, finding); }), /findings: .*at most 20 findings/],
    [change(b => { b.findings[0].citations = Array.from({ length: 5 }, citation); }), /findings\[0\]\.citations: .*at most 4 citations/],
    [change(b => { b.findings[0].claim = long(1601); }), /findings\[0\]\.claim: .*1600/],
    [change(b => { b.findings[0].claim = ''; }), /findings\[0\]\.claim: .*nonempty/],
    [change(b => { b.findings[0].reason = long(1201); }), /findings\[0\]\.reason: .*1200/],
    [change(b => { b.question = long(4001); }), /question: .*4000/],
    [change(b => { b.questions = Array(13).fill('Which control?'); }), /questions: .*at most 12/],
    [change(b => { b.gaps = [long(1201)]; }), /gaps\[0\]: .*1200/],
    [change(b => { b.findings[0].note = 'extra'; }), /findings\[0\]: Remove fields/],
    [change(b => { b.findings[0].citations[0].locator = 'https://example.invalid/'; }), /findings\[0\]\.citations\[0\]: Remove fields/],
    [change(b => { b.findings[0].citations[0].start = 0; }), /citations\[0\]\.lines: /],
    [change(b => { b.findings[0].citations[0].end = 90; }), /citations\[0\]\.lines: .*1-80 lines/],
    [change(b => { b.findings[0].citations[0].sourceId = long(65); }), /citations\[0\]\.sourceId: /],
    [change(b => { b.findings[0].citations[0].quote = long(1001); }), /citations\[0\]\.quote: .*1000/],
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
