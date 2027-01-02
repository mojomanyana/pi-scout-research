import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createResearch } from '../worker/research.mjs';
import { diagnostic } from '../lib/worker-failure.mjs';

const secret = 'Authorization: secret-provider-token /private/catalog.json';
const request = { mode: 'public', requestId: 'fixture-request', question: 'What is supported?', scope: 'Synthetic sources only', sources: [],
  model: { provider: 'fixture', id: 'fixture' } };
const brief = { question: request.question, scope: request.scope, questions: [], doneWhen: 'Report available evidence', findings: [], gaps: [] };
const fetched = content => ({ result: { structuredContent: { urls: [{ url: 'https://example.invalid/', status: 200, content }] } } });
const invoke = (research, name, args, executeTool = async () => { throw Error(secret); }) =>
  research.tools.find(tool => tool.name === name).execute('fixture-call', args, undefined, undefined, { executeTool });
const classified = code => error => {
  assert.equal(error.code, code);
  if (['BRIEF_INVALID', 'SOURCE_LIMIT'].includes(code)) assert.ok(error.message.startsWith(diagnostic(code).summary));
  else assert.equal(error.message, diagnostic(code).summary);
  assert.equal(error.cause, undefined);
  assert.doesNotMatch(JSON.stringify(error) + error.message, /secret-provider-token|private\/catalog/);
  return true;
};
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'scout-research-failure-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const briefRoot = join(root, 'briefs');
  const research = createResearch(request, briefRoot);
  await research.initialize();
  return { root, briefRoot, research };
}

test('source failures are static, distinct and recoverable without retaining provider error text', async t => {
  const { research } = await fixture(t);
  await assert.rejects(invoke(research, 'research_fetch', { url: 'https://example.invalid/' }), classified('SOURCE_FETCH_FAILED'));
  await assert.rejects(invoke(research, 'research_search', { query: 'Fixture' }), classified('SOURCE_SEARCH_FAILED'));
  await assert.rejects(invoke(research, 'research_fetch', { url: 'https://example.invalid/' }, async () => undefined), classified('SOURCE_RESULT_INVALID'));
  await assert.rejects(invoke(research, 'research_search', { query: 'Fixture' }, async () => ({ result: { structuredContent: { queries: [null] } } })), classified('SOURCE_RESULT_INVALID'));
  await assert.rejects(invoke(research, 'research_fetch', { url: 'https://example.invalid/' }), classified('SOURCE_FETCH_FAILED'));
  assert.deepEqual(research.observedFailures(), ['SOURCE_FETCH_FAILED', 'SOURCE_SEARCH_FAILED', 'SOURCE_RESULT_INVALID']);
  const copied = research.observedFailures(); copied.push(secret);
  assert.equal(research.observedFailures().length, 3);

  const source = await invoke(research, 'research_fetch', { url: 'https://example.invalid/' }, async () => fetched('Fixture evidence.'));
  assert.equal(source.details.trusted, false);
  const saved = await invoke(research, 'research_brief', brief);
  assert.equal(saved.details.saved, true);
  assert.equal(research.hasModelBrief(), true);
  assert.equal(research.sources().length, 1);
  assert.equal(Object.hasOwn(saved.details, 'observedFailures'), false);
});

test('fetch status, locator, text and snapshot limits are classified without returning source error bodies', async t => {
  const { research } = await fixture(t);
  const cases = [
    [{ isError: true, result: { error: secret } }, 'SOURCE_FETCH_FAILED'],
    [{ result: { structuredContent: { urls: [{ error: secret }] } } }, 'SOURCE_FETCH_FAILED'],
    [{ result: { structuredContent: { urls: [{ url: 'https://example.invalid/', status: 503, content: secret }] } } }, 'SOURCE_FETCH_FAILED'],
    [{ result: { structuredContent: { urls: [{ url: 'https://other.invalid/', content: secret }] } } }, 'SOURCE_RESULT_INVALID'],
    [fetched(''), 'SOURCE_RESULT_INVALID'],
    [fetched('x'.repeat(8 * 1024 * 1024 + 1)), 'SOURCE_LIMIT'],
  ];
  for (const [outcome, code] of cases) {
    await assert.rejects(invoke(research, 'research_fetch', { url: 'https://example.invalid/' }, async () => outcome), classified(code));
  }
  let calls = 0;
  await assert.rejects(invoke(research, 'research_fetch', { url: 'https://secret-provider-token:password@example.invalid/' }, async () => { calls++; }), classified('SOURCE_URLS_INVALID'));
  assert.equal(calls, 0);
  assert.deepEqual(research.sources(), []);
});

test('partial search success replaces raw provider diagnostics before source retention', async t => {
  const { research } = await fixture(t);
  const outcome = await invoke(research, 'research_search', { query: 'Fixture' }, async () => ({ result: { structuredContent: { queries: [
    { query: 'Fixture', provider: 'exa', error: secret, results: [] },
    { query: 'Fixture', provider: 'exa', results: [{ title: 'Fixture', url: 'https://example.invalid/', snippet: 'Evidence' }] },
  ] } } }));
  assert.equal(outcome.details.queries[0].error, 'Public search failed');
  assert.doesNotMatch(JSON.stringify(outcome) + JSON.stringify(research.sources()), /secret-provider-token/);
  assert.deepEqual(research.observedFailures(), []);
});

test('brief validation and storage have separate static failures and bounded observed history', async t => {
  const { briefRoot, research } = await fixture(t);
  await assert.rejects(invoke(research, 'research_brief', { ...brief, question: secret }), classified('BRIEF_INVALID'));
  assert.equal(research.hasModelBrief(), false);
  await assert.rejects(invoke(research, 'research_brief', { ...brief, findings: [{ claim: 'Unsupported', status: 'supported', reason: 'Fixture',
    citations: [{ sourceId: 'absent', start: 1, end: 1, quote: secret }] }] }), classified('BRIEF_INVALID'));
  await rm(briefRoot, { recursive: true });
  await writeFile(briefRoot, secret);
  await assert.rejects(invoke(research, 'research_brief', brief), classified('BRIEF_STORAGE_FAILED'));
  await assert.rejects(createResearch(request, briefRoot).initialize(), classified('BRIEF_STORAGE_FAILED'));
  assert.equal(research.hasModelBrief(), false);
  await assert.rejects(invoke(research, 'research_search', { query: 'Fixture' }), classified('SOURCE_SEARCH_FAILED'));
  await assert.rejects(invoke(research, 'research_fetch', { url: 'https://example.invalid/' }), classified('SOURCE_FETCH_FAILED'));
  await assert.rejects(invoke(research, 'research_fetch', { url: 'https://example.invalid/' }, async () => fetched('')), classified('SOURCE_RESULT_INVALID'));
  await assert.rejects(invoke(research, 'research_fetch', { url: 'https://example.invalid/' }, async () => fetched('x'.repeat(8 * 1024 * 1024 + 1))), classified('SOURCE_LIMIT'));
  assert.equal(research.observedFailures().length, 6);
  assert.equal(new Set(research.observedFailures()).size, 6);
  assert.doesNotMatch(JSON.stringify(research.observedFailures()), /secret-provider-token/);
});

async function sessionFixture(t, scenario) {
  const { root } = await fixture(t);
  const key = `scout-session-fixture-${randomUUID()}`;
  globalThis[Symbol.for(key)] = scenario;
  t.after(() => { delete globalThis[Symbol.for(key)]; });
  await mkdir(join(root, 'worker')); await mkdir(join(root, 'research'));
  await writeFile(join(root, 'research', 'SKILL.md'), 'Synthetic offline session fixture.');
  let source = await readFile(new URL('../worker/session.mjs', import.meta.url), 'utf8');
  source = source.replaceAll("'@earendil-works/pi-coding-agent'", "'./sdk.mjs'").replaceAll("'@earendil-works/pi-ai'", "'./sdk.mjs'");
  for (const relative of ['./bridge.mjs', './research.mjs', '../lib/worker-failure.mjs', '../lib/supplied-passages.mjs']) {
    const actual = new URL(relative, new URL('../worker/session.mjs', import.meta.url)).href;
    source = source.replaceAll(`'${relative}'`, JSON.stringify(actual));
  }
  await writeFile(join(root, 'worker', 'session.mjs'), source);
  await writeFile(join(root, 'worker', 'sdk.mjs'), `
const scenario = globalThis[Symbol.for(${JSON.stringify(key)})];
export const createExtensionRuntime = () => ({});
export class DefaultResourceLoader {}
export const SettingsManager = { inMemory: value => value };
export const SessionManager = { inMemory: () => ({}) };
export const ModelRuntime = { create: async () => ({ registerProvider() {}, getModel: () => ({}) }) };
export const createAssistantMessageEventStream = () => { throw Error('Fixture must not stream a model'); };
export const parseStreamingJson = JSON.parse;
export async function createAgentSession(options) {
  return { session: { messages: scenario.messages ?? [{role:'assistant',stopReason:'stop'}],
    bindExtensions: async () => {}, setActiveToolsByName() {}, subscribe() {},
    prompt: async () => scenario.prompt?.(options.customTools),
    getLastAssistantText: () => scenario.answer ?? 'Synthetic answer',
    getSessionStats: () => ({ tokens: {input:0,output:0,cacheRead:0,cacheWrite:0,total:0},assistantMessages:0 }),
    extensionRunner: {emit: async () => { scenario.shutdown = true; if (scenario.shutdownError) throw Error('secret-provider-token'); }},
    dispose: () => {scenario.disposed = true; if (scenario.disposeError) throw Error('secret-provider-token');}, abort: async () => {},
  } };
}
`);
  const { runResearch } = await import(pathToFileURL(join(root, 'worker', 'session.mjs')).href);
  return { root, runResearch: async (...args) => {
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR, previousCookies = process.env.PI_ALLOW_BROWSER_COOKIES;
    try { return await runResearch(...args); }
    finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      if (previousCookies === undefined) delete process.env.PI_ALLOW_BROWSER_COOKIES; else process.env.PI_ALLOW_BROWSER_COOKIES = previousCookies;
    }
  } };
}

test('session terminal failures keep static model/output codes and always dispose', async t => {
  const cases = [
    [{ prompt: async () => { throw Error(secret); } }, {}, 'MODEL_REQUEST_FAILED'],
    [{ messages: [] }, {}, 'MODEL_INCOMPLETE'],
    [{ messages: [{ role: 'assistant', stopReason: 'length', errorMessage: secret }] }, {}, 'MODEL_INCOMPLETE'],
    [{ messages: [{ role: 'assistant', stopReason: 'error', errorMessage: secret }] }, { failureCode: 'MODEL_RESPONSE_INVALID' }, 'MODEL_RESPONSE_INVALID'],
    [{ answer: ' ' }, {}, 'ANSWER_MISSING'],
    [{ shutdownError: true, disposeError: true }, {}, 'WORKER_FAILED'],
    [{ shutdownError: true, prompt: async tools => tools.find(tool => tool.name === 'research_brief').execute('fixture', brief) }, {}, 'WORKER_FAILED'],
    [{ disposeError: true, prompt: async tools => tools.find(tool => tool.name === 'research_brief').execute('fixture', brief) }, {}, 'WORKER_FAILED'],
  ];
  for (const [scenario, bridge, code] of cases) {
    const { root, runResearch } = await sessionFixture(t, scenario);
    await assert.rejects(runResearch({ ...request, mode: 'offline' }, bridge, { cwd: root }), classified(code));
    assert.equal(scenario.shutdown, true); assert.equal(scenario.disposed, true);
  }
});

test('normal session finish retains missing or corrected briefs as incomplete without extra calls', async t => {
  for (const recover of [false, true]) {
    const scenario = { prompt: async tools => {
      await assert.rejects(tools.find(tool => tool.name === 'research_brief').execute('fixture', { ...brief, question: secret }), classified('BRIEF_INVALID'));
      if (recover) await tools.find(tool => tool.name === 'research_brief').execute('fixture', brief);
    } };
    const { root, runResearch } = await sessionFixture(t, scenario);
    const completed = await runResearch({ ...request, mode: 'offline' }, {}, { cwd: root });
    assert.equal(completed.status, 'incomplete');
    assert.equal(Object.hasOwn(completed, 'observedFailures'), false);
    assert.deepEqual(completed.brief.findings, []);
    if (!recover) {
      assert.match(completed.brief.gaps.join(' '), /without a valid model-authored brief/);
      assert.match(completed.brief.gaps.join(' '), /question/);
      assert.doesNotMatch(JSON.stringify(completed), /secret-provider-token/);
    }
    assert.equal(scenario.shutdown, true); assert.equal(scenario.disposed, true);
  }
});

test('normal finish without a brief retains a minimal gap receipt and ignores final-answer claims', async t => {
  const scenario = { answer: 'Unsupported claim: all accessibility checks passed.' };
  const { root, runResearch } = await sessionFixture(t, scenario);
  const completed = await runResearch({ ...request, mode: 'offline' }, {}, { cwd: root });
  assert.equal(completed.status, 'incomplete');
  assert.deepEqual(completed.brief.findings, []);
  assert.match(completed.brief.gaps[0], /without a valid model-authored brief/);
  assert.doesNotMatch(completed.answer, /all accessibility checks passed/);
  assert.equal(completed.usage.modelCalls, 0, 'No fallback model call');
  assert.equal(scenario.shutdown, true); assert.equal(scenario.disposed, true);
});

test('a discovered page above the old size is kept whole, with its best passages shown and their lines named', async t => {
  const { research } = await fixture(t);
  const lines = [...Array(12000).fill('Details and headers'), 'This setting is supported.', ...Array(3000).fill('Appendix')];
  const read = await invoke(research, 'research_fetch', { url: 'https://example.invalid/' }, async () => fetched(lines.join('\n')));
  const { text, id } = research.sources()[0];
  assert.equal(text, lines.join('\n'));
  assert.equal(read.details.id, id);
  assert.equal(read.details.preview, text.slice(0, 3200));
  assert.match(read.details.note, new RegExp(`of ${text.length} characters.*research_read`));
  const hit = read.details.passages.find(passage => passage.text.includes('This setting is supported.'));
  assert.equal(lines.slice(hit.start - 1, hit.end).join('\n').includes('This setting is supported.'), true);
  assert.ok(read.content[0].text.length < 20000);
  const last = await invoke(research, 'research_read', { sourceId: id, start: 1, end: lines.length, offset: hit.offset });
  assert.ok(last.details.passage.startsWith(hit.text.slice(0, 500)));
  await invoke(research, 'research_brief', { ...brief, findings: [{ claim: 'Supported.', reason: 'Explicit', status: 'supported',
    citations: [{ sourceId: id, start: 12001, end: 12001, quote: 'This setting is supported.' }] }] });
  assert.equal((await research.finish('A finding.')).status, 'complete');
});

test('a short page is shown whole at once', async t => {
  const { research } = await fixture(t);
  const text = 'A short rule. '.repeat(500);
  const read = await invoke(research, 'research_fetch', { url: 'https://example.invalid/' }, async () => fetched(text));
  assert.equal(read.details.preview, text);
  assert.equal(Object.hasOwn(read.details, 'note'), false);
});

test('many large pages are kept; the store is full only far above real research, and then only the last page is missing', async t => {
  const { research } = await fixture(t);
  const page = (index, size) => ({ result: { structuredContent: { urls: [{ url: `https://example.invalid/${index}`, status: 200, content: `Page ${index}. ` + 'x'.repeat(size) }] } } });
  const fetch = (index, size) => invoke(research, 'research_fetch', { url: `https://example.invalid/${index}` }, async () => page(index, size));
  for (let index = 0; index < 20; index++) await fetch(index, 1024 * 1024);
  assert.equal(research.sources().length, 20);
  await assert.rejects(fetch(20, 6 * 1024 * 1024), error => error.code === 'SOURCE_LIMIT' &&
    /one page may have 8 million characters, all pages together 24 MiB\. This page has 6291465 characters\. Use the pages already read/.test(error.message));
  await fetch(21, 1000);
  assert.equal(research.sources().length, 21);
  await assert.rejects(fetch(3, 6 * 1024 * 1024), classified('SOURCE_LIMIT'));
  assert.ok(research.sources().some(source => source.locator.endsWith('/3')));
});

test('research without a saved brief names every page it read and every mistake', async t => {
  const { research } = await fixture(t);
  for (let index = 0; index < 60; index++) await invoke(research, 'research_fetch', { url: `https://example.invalid/${index}` },
    async () => ({ result: { structuredContent: { urls: [{ url: `https://example.invalid/${index}`, status: 200, content: `Page ${index}` }] } } }));
  await assert.rejects(invoke(research, 'research_brief', { ...brief, doneWhen: ' ', findings: [{ claim: '', status: 'supported', reason: 'Fixture', citations: [] }] }),
    error => /doneWhen, findings\[0\]\.claim|findings\[0\]\.claim, doneWhen/.test(error.message) && /findings\[0\]\.citations: /.test(error.message));
  const done = await research.finish('An answer without evidence.');
  const gaps = done.brief.gaps.join('\n');
  for (let index = 0; index < 60; index++) assert.ok(gaps.includes(`— https://example.invalid/${index}\n`) || gaps.endsWith(`— https://example.invalid/${index}`), `page ${index}`);
  assert.match(gaps, /findings\[0\]\.claim/);
  assert.match(gaps, /findings\[0\]\.citations/);
});

test('a reached allowance delivers the saved draft or the pages read, but stays a failure when nothing was read', async t => {
  const stopped = [{ role: 'assistant', stopReason: 'error' }], bridge = { failureCode: 'REQUEST_LIMIT' };
  const run = async (prompt, mode = 'offline') => {
    const scenario = { messages: stopped, prompt };
    const { root, runResearch } = await sessionFixture(t, scenario);
    return runResearch({ ...request, mode }, bridge, { cwd: root });
  };
  const draft = await run(async tools => tools.find(tool => tool.name === 'research_brief').execute('fixture', { ...brief, gaps: ['Not yet checked.'] }));
  assert.equal(draft.status, 'incomplete');
  assert.deepEqual(draft.brief.gaps, ['Not yet checked.', 'The research allowance was used up before the worker finished.']);
  assert.match(draft.answer, /allowance/);
  await assert.rejects(run(async () => {}), classified('REQUEST_LIMIT'));
});

test('a refused draft that the model does not correct is not lost: what holds is kept, the rest is marked unverified', async t => {
  const { research } = await fixture(t);
  const page = 'Records are kept for 37 days.\nThe log is kept for one year.\n' + 'long '.repeat(26).trim();
  const { details: { id: sourceId } } = await invoke(research, 'research_fetch', { url: 'https://example.invalid/' }, async () => fetched(page));
  const cite = (quote, start) => ({ sourceId, start, end: start, quote });
  const draft = { ...brief, doneWhen: 'Both periods are found.', questions: ['Which log?'], gaps: ['The backup was not checked.', ' '], findings: [
    { claim: 'Records: 37 days.', status: 'supported', reason: 'Stated.', citations: [cite('kept for 37 days', 1)] },
    { claim: 'The log: one year.', status: 'supported', reason: 'Stated.', citations: [cite('kept for one year', 2), cite('kept for two years', 2)] },
    { claim: 'A long line.', status: 'supported', reason: 'Quoted in full.', citations: [cite('long '.repeat(26).trim(), 3)] },
    { claim: 'Backups may exist.', status: 'unverified', reason: 'Not seen.', citations: [] },
  ] };
  await assert.rejects(invoke(research, 'research_brief', draft), classified('BRIEF_INVALID'));
  assert.deepEqual([research.hasModelBrief(), research.hasDraft()], [false, true]);
  const done = await research.finish('Ignored.', 'allowance');
  assert.equal(done.status, 'incomplete');
  assert.deepEqual(done.brief.findings.map(finding => [finding.claim, finding.status, finding.reason, finding.citations.map(citation => citation.quote)]), [
    ['Records: 37 days.', 'supported', 'Stated.', ['kept for 37 days']],
    ['The log: one year.', 'supported', 'Stated.', ['kept for one year']],
    ['A long line.', 'unverified', 'Quoted in full.', []],
    ['Backups may exist.', 'unverified', 'Not seen.', []],
  ]);
  assert.deepEqual([done.brief.doneWhen, done.brief.questions, done.brief.gaps[0]], [draft.doneWhen, draft.questions, draft.gaps[0]]);
  const gaps = done.brief.gaps.join('\n');
  assert.match(gaps, /last draft was refused.* 2 citations/);
  assert.match(gaps, /findings\[2\]\.citations\[0\]\.quote: Use an exact excerpt of at most 25 words/);
  assert.match(gaps, /allowance was used up/);
  assert.doesNotMatch(gaps, /Retrieved but not assessed/, 'the page is cited');
  // A draft that is accepted later replaces it.
  await invoke(research, 'research_brief', { ...draft, gaps: [], findings: draft.findings.slice(0, 1) });
  assert.equal((await research.finish('An answer.')).status, 'complete');
});

test('a quote without line numbers is refused for its real reason, so that one new draft is enough', async t => {
  const { research } = await fixture(t);
  const page = 'Records are kept for 37 days.\r\nThe log is kept\r\nfor one year.\r\nSame line.\r\nSame line.\r\n' + 'long '.repeat(26);
  const { details: { id: sourceId } } = await invoke(research, 'research_fetch', { url: 'https://example.invalid/' }, async () => fetched(page));
  const submit = (...citations) => invoke(research, 'research_brief', { ...brief, findings: citations.map(citation =>
    ({ claim: 'A claim.', status: 'supported', reason: 'Stated.', citations: [citation] })) });
  const refused = await submit({ sourceId, quote: 'kept for 38 days' }, { sourceId: 'page-1', quote: 'kept for 37 days' }, { sourceId, quote: 'long '.repeat(26).trim() },
    { sourceId, quote: 'Same line.' }, { sourceId }, { sourceId, start: 1, quote: 'kept for 37 days' }).then(() => assert.fail('accepted'), error => error);
  const { correction: { others, ...first } } = refused;
  assert.deepEqual([first, ...others].map(({ field, code }) => [field.replace(/^findings\[(\d)\]\.citations\[0\]\./, '$1 '), code]), [['0 quote', 'QUOTE_NOT_EXACT'],
    ['1 sourceId', 'SOURCE_UNKNOWN'], ['2 quote', 'QUOTE_WORDS'], ['3 lines', 'QUOTE_REPEATED'], ['4 quote', 'TEXT_1000'], ['5 lines', 'LINE_RANGE']]);
  assert.match(refused.message, /findings\[2\]\.citations\[0\]\.quote: Use an exact excerpt of at most 25 words from the stated lines\. It has 26 words\./);
  assert.match(refused.message, /findings\[3\]\.citations\[0\]\.lines: This quote stands in the source more than once\. Add its lines with start and end\./);
  // A quote that stands there once needs no lines, also when the model wrote other line ends than the page has.
  await submit({ sourceId, quote: 'kept for 37 days' }, { sourceId, quote: 'log is kept\nfor one year' }, { sourceId, start: 5, end: 5, quote: 'Same line.' });
  const done = await research.finish('An answer.');
  assert.deepEqual(done.brief.findings.map(({ citations: [{ start, end, quote }] }) => [start, end, quote]),
    [[1, 1, 'kept for 37 days'], [2, 3, 'log is kept\r\nfor one year'], [5, 5, 'Same line.']]);
});

test('a refused draft that is too big to be saved costs only itself', async t => {
  const { research } = await fixture(t);
  await invoke(research, 'research_fetch', { url: 'https://example.invalid/' }, async () => fetched('One page.'));
  const huge = { ...brief, findings: [{ claim: 'x'.repeat(1024 * 1024), status: 'unverified', reason: 'Seen.', citations: [] }] };
  await assert.rejects(invoke(research, 'research_brief', huge), error => /has 1048\d{3} bytes; at most 1048576/.test(error.message));
  const done = await research.finish('Ignored.');
  assert.deepEqual([done.status, done.brief.findings.length], ['incomplete', 0]);
  assert.match(done.brief.gaps.join('\n'), /too big.*\n.*Retrieved but not assessed: .*example\.invalid/s);
});

test('a refused draft is delivered when the provider fails, the answer is cut or the allowance ends right after it', async t => {
  const wrong = { ...brief, findings: [{ claim: 'It is supported.', status: 'supported', reason: 'Seen.', citations: [{ sourceId: 'absent', start: 1, end: 1, quote: 'x' }] }] };
  const submit = async tools => { await assert.rejects(tools.find(tool => tool.name === 'research_brief').execute('fixture', wrong)); };
  for (const [last, bridge, answer] of [[{ role: 'assistant', stopReason: 'error' }, {}], [{ role: 'assistant', stopReason: 'length' }, {}, ' '],
    [{ role: 'assistant', stopReason: 'length' }, {}, 'It is supp'], [{ role: 'assistant', stopReason: 'error' }, { failureCode: 'REQUEST_LIMIT' }], [{ role: 'assistant', stopReason: 'stop' }, {}, ' ']]) {
    const { root, runResearch } = await sessionFixture(t, { messages: [last], prompt: submit, answer });
    const done = await runResearch({ ...request, mode: 'offline' }, bridge, { cwd: root });
    assert.deepEqual([done.status, done.brief.findings[0].claim, done.brief.findings[0].status], ['incomplete', 'It is supported.', 'unverified']);
  }
});
