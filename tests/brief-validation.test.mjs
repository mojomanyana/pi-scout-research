import test from 'node:test';
import assert from 'node:assert/strict';
import { Catalog, digest } from '../lib/catalog.mjs';
import { validateBrief, briefOutcome } from '../lib/brief.mjs';
import { briefValidation, briefCorrection, correctionText } from '../lib/brief-validation.mjs';

const sourceText = 'Use a visible label for each input.\n' + Array.from({ length: 26 }, (_, index) => `word${index}`).join(' ');
const source = { id: 'forms', title: 'Form guidance', locator: 'fixture:forms',
  retrievedAt: '2026-11-15T00:00:00Z', text: sourceText, sha256: digest(sourceText) };
const catalog = new Catalog({ version: 1, sources: [source] });
const valid = () => ({ question: 'How should inputs be labelled?', scope: 'This supplied document only',
  questions: [], doneWhen: 'The supported guidance and any gaps are stated.', gaps: [],
  findings: [{ claim: 'Inputs need visible labels.', status: 'supported', reason: 'The source gives this instruction.',
    citations: [{ sourceId: 'forms', start: 1, end: 1, quote: 'Use a visible label for each input.' }] }] });

function correctionFor(change) {
  const brief = valid(); change(brief);
  try { validateBrief(brief, catalog); }
  catch (error) { return { correction: briefCorrection(error), error }; }
  assert.fail('Invalid brief was accepted');
}

test('citation corrections identify the field and a bounded repair without leaking submitted values', () => {
  const secret = 'token=private-source-text';
  const cases = [
    [brief => { brief.findings[0].citations[0].sourceId = secret; }, 'SOURCE_UNKNOWN', 'sourceId'],
    [brief => { brief.findings[0].citations[0].start = 0; }, 'LINE_RANGE', 'lines'],
    [brief => { delete brief.findings[0].citations[0].end; }, 'LINE_RANGE', 'lines'],
    [brief => { brief.findings[0].citations[0].start = 2; brief.findings[0].citations[0].end = 1; }, 'LINE_RANGE', 'lines'],
    [brief => { brief.findings[0].citations[0].start = 3; brief.findings[0].citations[0].end = 3; }, 'LINE_START', 'lines'],
    [brief => { brief.findings[0].citations[0].quote = secret; }, 'QUOTE_NOT_EXACT', 'quote'],
    [brief => { Object.assign(brief.findings[0].citations[0], { start: 2, end: 2, quote: sourceText.split('\n')[1] }); }, 'QUOTE_WORDS', 'quote'],
  ];
  for (const [change, code, suffix] of cases) {
    const { correction, error } = correctionFor(change);
    assert.equal(correction.code, code);
    assert.equal(correction.field, `findings[0].citations[0].${suffix}`);
    assert.ok(correction.message.length < 240);
    assert.equal(JSON.stringify(correction).includes(secret), false);
    assert.equal(error.message.includes(secret), false);
  }
  const corrected = validateBrief(valid(), catalog);
  assert.equal(corrected.findings[0].citations[0].sha256, source.sha256);
  assert.equal(corrected.findings[0].citations[0].quote, valid().findings[0].citations[0].quote);
});

test('brief corrections distinguish unsupported claims, wrong shapes and empty text', () => {
  const cases = [
    [brief => { brief.findings[0].citations = []; }, 'CITATION_REQUIRED', 'findings[0].citations'],
    [brief => { brief.findings[0].citations = 'none'; }, 'CITATIONS', 'findings[0].citations'],
    [brief => { brief.findings[0].claim = ' '; }, 'TEXT', 'findings[0].claim'],
    [brief => { brief.findings[0].reason = 5; }, 'TEXT', 'findings[0].reason'],
    [brief => { brief.findings[0].status = 'approved'; }, 'FINDING_STATUS', 'findings[0].status'],
    [brief => { brief.questions = 'Question'; }, 'LIST', 'questions'],
    [brief => { brief.gaps = ['Known gap', '']; }, 'TEXT', 'gaps[1]'],
    [brief => { brief.question = ''; }, 'TEXT', 'question'],
    [brief => { brief.findings = {}; }, 'FINDINGS', 'findings'],
    [brief => { brief.findings = [null]; }, 'FINDING_OBJECT', 'findings[0]'],
    [brief => { brief.findings[0].citations = [null]; }, 'CITATION_OBJECT', 'findings[0].citations[0]'],
  ];
  for (const [change, code, field] of cases) {
    const { correction } = correctionFor(change);
    assert.equal(correction.code, code);
    assert.equal(correction.field, field);
  }
  assert.throws(() => validateBrief(null, catalog), error => briefCorrection(error)?.code === 'BRIEF_OBJECT');
});

test('a big real brief is kept whole: many findings and citations, long claims, reasons, questions and gaps', () => {
  const brief = valid(), citation = brief.findings[0].citations[0], long = length => 'Real words. '.repeat(length / 12);
  brief.question = long(40008); brief.scope = long(40008); brief.doneWhen = long(40008);
  brief.questions = Array(130).fill('Which label?'); brief.gaps = Array(130).fill(long(2400));
  brief.findings = Array.from({ length: 210 }, (_, index) => ({ claim: `Finding ${index}`, status: 'supported', reason: 'Stated there.',
    citations: Array(index ? 1 : 45).fill(citation) }));
  brief.findings[7].claim = long(16008); brief.findings[8].reason = long(12000);
  const saved = validateBrief(brief, catalog, { exactFields: true });
  for (const key of ['question', 'scope', 'doneWhen', 'questions', 'gaps']) assert.deepEqual(saved[key], brief[key]);
  assert.deepEqual(saved.findings.map(({ claim, reason, citations }) => [claim, reason, citations.length]),
    brief.findings.map(({ claim, reason, citations }) => [claim, reason, citations.length]));
  assert.ok(Buffer.byteLength(JSON.stringify(saved)) > 10 * 24000);
  brief.findings[209].citations = [{ ...citation, quote: 'Invented.' }];
  assert.throws(() => validateBrief(brief, catalog), error => briefCorrection(error).field === 'findings[209].citations[0].quote');
});

test('every mistake of a draft is named at once, so one new draft can repair them all', () => {
  const { correction, error } = correctionFor(brief => {
    const [good] = brief.findings;
    const cite = change => ({ ...good, citations: [{ ...good.citations[0], ...change }] });
    brief.findings = [good, cite({ quote: 'Invented words.' }), cite({ sourceId: 'elsewhere' }), cite({ quote: 'Also invented.' }),
      { ...good, citations: [] }];
    brief.gaps = [''];
  });
  assert.equal(correction.field, 'findings[1].citations[0].quote');
  assert.deepEqual(correction.others.map(item => item.field),
    ['findings[2].citations[0].sourceId', 'findings[3].citations[0].quote', 'findings[4].citations', 'gaps[0]']);
  // The same advice is written once for all its fields.
  assert.equal(error.message.split('The quote is not an exact excerpt').length, 2);
  for (const { field } of [correction, ...correction.others]) assert.ok(error.message.includes(field), field);
  assert.equal(error.message, correctionText(correction));
  assert.doesNotMatch(error.message, /Invented|Also|elsewhere/);
});

test('a quote in a wide line range is kept with the lines of the quote itself', () => {
  const text = Array.from({ length: 5000 }, (_, index) => `Line ${index + 1} says ${index + 1}.`).join('\n');
  const manual = { ...source, id: 'manual', text, sha256: digest(text) };
  const wide = new Catalog({ version: 1, sources: [manual] });
  const cite = value => { const c = wide.citation({ sourceId: 'manual', ...value }); return [c.start, c.end, c.quote]; };
  assert.deepEqual(cite({ start: 1, end: 5000, quote: 'Line 4321 says 4321.' }), [4321, 4321, 'Line 4321 says 4321.']);
  assert.deepEqual(cite({ start: 100, end: 900, quote: 'says 500.\nLine 501' }), [500, 501, 'says 500.\nLine 501']);
  // A narrow range stays as the model gave it.
  assert.deepEqual(cite({ start: 10, end: 20, quote: 'Line 15 says 15.' }), [10, 20, 'Line 15 says 15.']);
  assert.throws(() => cite({ start: 1, end: 4000, quote: 'Line 4321 says 4321.' }), error => briefCorrection(error).code === 'QUOTE_NOT_EXACT');
});

test('a brief above the last limit says how big it is and how big it may be', () => {
  const { correction } = correctionFor(brief => { brief.question = '界'.repeat(200000); brief.scope = '界'.repeat(200000); });
  assert.equal(correction.code, 'BRIEF_BYTES');
  assert.equal(correction.field, 'brief');
  assert.match(correction.message, /12\d{5} bytes/);
  assert.match(correction.message, /1048576/);
});

test('only locally created allowlisted corrections are trusted, independently of exception text', () => {
  const secret = 'Bearer private-provider-response';
  assert.equal(briefCorrection(new Error(secret)), undefined);
  assert.equal(briefCorrection({ name: 'BriefValidationError', code: 'QUOTE_WORDS', message: secret }), undefined);
  assert.equal(briefCorrection(null), undefined);
  const error = briefValidation('REQUEST_MISMATCH', 'scope');
  error.message = secret;
  const correction = briefCorrection(error);
  assert.equal(correction.field, 'scope');
  assert.equal(correction.code, 'REQUEST_MISMATCH');
  assert.equal(JSON.stringify(correction).includes(secret), false);
  assert.equal(Object.isFrozen(correction), true);
  assert.equal(briefCorrection(briefValidation(secret, secret)).field, 'brief');
  assert.equal(JSON.stringify(briefCorrection(briefValidation(secret, secret))).includes(secret), false);
});

test('saved coverage remains incomplete for empty, unverified or explicitly gapped findings', () => {
  const supported = validateBrief(valid(), catalog);
  assert.equal(briefOutcome(supported), 'complete');
  assert.equal(briefOutcome({ ...supported, gaps: ['Keyboard reordering evidence is unavailable.'] }), 'incomplete');
  assert.equal(briefOutcome({ ...supported, findings: [] }), 'incomplete');
  assert.equal(briefOutcome({ ...supported, findings: [{ claim: 'Not checked', status: 'unverified', reason: 'Source unavailable', citations: [] }] }), 'incomplete');
  const unresolved = valid(); unresolved.findings[0].status = 'unverified'; unresolved.findings[0].citations = [];
  assert.equal(validateBrief(unresolved, catalog).findings[0].status, 'unverified');
});

test('exact-field validation refuses unknown brief, finding and citation fields without echoing them', () => {
  const secret = 'token=private-field';
  const cases = [
    [brief => { brief[secret] = 1; }, 'brief'],
    [brief => { brief.findings[0][secret] = 1; }, 'findings[0]'],
    [brief => { brief.findings[0].citations[0][secret] = 1; }, 'findings[0].citations[0]'],
  ];
  for (const [change, field] of cases) {
    const brief = valid(); change(brief);
    assert.equal(validateBrief(brief, catalog).findings.length, 1, 'default validation keeps its existing behavior');
    try { validateBrief(brief, catalog, { exactFields: true }); assert.fail('Unknown field was accepted'); }
    catch (error) {
      assert.deepEqual({ ...briefCorrection(error) }, { code: 'FIELD_UNKNOWN', field, message: 'Remove fields that are not part of the research brief schema.' });
      assert.equal(error.message.includes(secret), false);
    }
  }
  assert.equal(validateBrief(valid(), catalog, { exactFields: true }).findings[0].citations[0].sha256, source.sha256);
});

test('the same mistake in a row of entries is named as a range', () => {
  const others = [1, 2, 5].map(i => briefValidation('SOURCE_UNKNOWN', `findings[0].citations[${i}].sourceId`))
    .concat(briefValidation('SOURCE_UNKNOWN', 'findings[1].citations[0].sourceId'), briefValidation('TEXT', 'gaps[7]'), briefValidation('TEXT', 'gaps[8]'));
  const error = briefValidation('SOURCE_UNKNOWN', 'findings[0].citations[0].sourceId', { others });
  assert.match(error.message, /^findings\[0\]\.citations\[0-2\]\.sourceId, findings\[0\]\.citations\[5\]\.sourceId, findings\[1\]\.citations\[0\]\.sourceId: /);
  assert.match(error.message, / gaps\[7-8\]: Use nonempty text\.$/);
  // A whole brief with wrong source IDs stays a short message.
  const many = Array.from({ length: 4000 }, (_, i) => briefValidation('SOURCE_UNKNOWN', `findings[${Math.floor(i / 40)}].citations[${i % 40}].sourceId`));
  assert.ok(briefValidation('SOURCE_UNKNOWN', 'sourceId', { others: many }).message.length < 5000);
});
