import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { digest } from '../lib/catalog.mjs';
import { chain } from './research-chain-fixture.mjs';

// A long text counts as working only when it arrives whole at the other end. These tests run the parent tool,
// the runner and a real worker process. No Docker, no network, no model.
const enabled = { skip: !process.env.SCOUT_PI_SDK_ROOT && 'Requires existing Pi SDK' };
const manual = lines => Array.from({ length: lines }, (_, i) => `Section ${i + 1}. ${'Plain manual text. '.repeat(3)}`).join('\n');

const text = result => result.content.map(part => part.text).join('\n');
// The same words stand for an update that was refused and for one that the output limit cut: both must be true.
const left = /not saved\..*If the output limit of the model cut the update, its end is missing\. What there is of it lies, unchecked, in (\S+\.refused\.json)/s;
const big = { settings: { PI_SCOUT_MAX_TOKENS: '100000000' }, model: { contextWindow: 4000000, maxTokens: 1000000 } };

test('a long question about a page of ten times the old size: the last line is found, the brief and the answer arrive whole', enabled, async t => {
  const url = 'https://docs.example/manual';
  const page = manual(24000) + '\nArchived records are kept for 37 days.';
  assert.ok(page.length > 10 * 131072);
  const question = 'How long are archived records kept? ' + 'Background that matters. '.repeat(1600), scope = 'The manual only. ' + 'Detail of the scope. '.repeat(1900);
  assert.ok(question.length > 40000 && scope.length > 39000);
  const answer = 'Archived records are kept for 37 days. ' + 'The whole answer. '.repeat(40000) + 'END OF THE ANSWER';
  assert.ok(answer.length > 10 * 65536);
  let findings, prompt;
  const fx = await chain(t, { ...big, pages: { [url]: page },
    script: ({ turn, tools, last, context }) => {
      if (turn === 1) { prompt = JSON.stringify(context.messages); assert.deepEqual(tools, ['research_supplied']); return { name: 'research_supplied', arguments: {} }; }
      if (turn === 2) {
        const [{ rest, passages }] = last.pages;
        assert.equal(rest.characters, page.length);
        assert.ok(rest.shown < 60000 && passages.length > 4);
        assert.match(last.note, /research_read/);
        return { name: 'research_read', arguments: { sourceId: rest.sourceId, start: rest.lines - 2, end: rest.lines } };
      }
      if (turn === 3) {
        assert.match(last.passage, /kept for 37 days\.$/);
        const cite = line => ({ sourceId: last.id, start: line, end: line, quote: `Section ${line}. Plain manual text.` });
        findings = Array.from({ length: 105 }, (_, i) => ({ claim: `Finding ${i + 1}: ${'c'.repeat(1700)}`, status: 'supported', reason: 'r'.repeat(1300),
          citations: Array.from({ length: 6 }, (_, n) => cite(100 * i + n + 1)) }));
        findings.push({ claim: '37 days.', status: 'supported', reason: 'The manual says so.', citations: [{ sourceId: last.id, start: last.end, end: last.end, quote: 'kept for 37 days' }] });
        return { name: 'research_brief', arguments: { questions: [], doneWhen: 'The number is found.', findings, gaps: [] } };
      }
      assert.equal(last.saved, true, JSON.stringify(last).slice(0, 500));
      return answer;
    } });
  const result = await fx.research({ question, scope, sourceUrls: [url] });
  assert.equal(result.isError, undefined, text(result).slice(0, 2000) + fx.stderr());
  assert.ok(prompt.includes(question.trim()) && prompt.includes(scope.trim()), 'the worker works with the whole question and scope');
  const { briefPath, briefReference: reference, researchStatus } = result.details;
  assert.equal(researchStatus, 'complete');
  assert.ok(reference.bytes > 10 * 24000);
  const brief = JSON.parse(await readFile(briefPath, 'utf8'));
  assert.deepEqual([brief.question, brief.scope], [question, scope]);
  assert.deepEqual(brief.findings.map(f => [f.claim, f.reason, f.citations.map(c => [c.quote, c.start, c.locator])]),
    findings.map(f => [f.claim, f.reason, f.citations.map(c => [c.quote, c.start, url])]));
  // The conversation sees the start of a very long answer, hears that there is more, and where the whole is.
  assert.ok(text(result).startsWith(answer.slice(0, 65536)));
  assert.ok(text(result).length < 70000, String(text(result).length));
  const [, shown, all, answerPath] = /first (\d+) of (\d+) characters[^]*? whole answer: (\S+\.answer\.md)/.exec(text(result));
  assert.deepEqual([Number(shown), Number(all)], [65536, answer.length]);
  assert.equal(await readFile(answerPath, 'utf8'), answer);
  // The session keeps no second copy of large pages. They lie beside the brief.
  assert.ok(JSON.stringify(result.details).length < 3000000);
  const [source] = result.details.result.sources.filter(source => source.id === brief.findings[0].citations[0].sourceId);
  assert.deepEqual([source.locator, source.text, source.characters], [url, undefined, page.length]);
  const kept = JSON.parse(await readFile(result.details.sourcesPath, 'utf8'));
  assert.equal(kept.find(item => item.id === source.id).text, page);
  assert.ok(text(result).includes(result.details.sourcesPath));
  // The model reads the brief in parts; no part is lost.
  let whole = '', offset;
  do { const part = (await fx.read({ reference, offset })).details; whole += part.excerpt; offset = part.nextOffset; } while (offset !== null);
  assert.equal(whole, await readFile(briefPath, 'utf8'));
});

test('an incomplete brief shows every finding and gap that fits, whole, and says how many are left', enabled, async t => {
  const url = 'https://docs.example/short';
  const long = 'A claim that needs more than three hundred characters. '.repeat(8).trim();
  const make = count => ({ questions: [], doneWhen: 'Done.', findings: Array.from({ length: count }, (_, i) => ({ claim: `Claim ${i + 1}. ${long}`, status: 'unverified', reason: 'Not seen.', citations: [] })),
    gaps: Array.from({ length: count }, (_, i) => `Open point ${i + 1}. ${long}`) });
  const fx = await chain(t, { ...big, pages: { [url]: 'A short page about something else.' }, script: ({ tools, context }) =>
    tools.includes('research_supplied') ? { name: 'research_supplied', arguments: {} }
      : { name: 'research_brief', arguments: make(JSON.stringify(context.messages).includes('A few open points?') ? 9 : 90) } });
  const few = await fx.research({ question: 'A few open points?', scope: 'Public', sourceUrls: [url] });
  for (let i = 1; i <= 9; i++) for (const line of [`- unverified: Claim ${i}. ${long}`, `Gap: Open point ${i}. ${long}`]) assert.ok(text(few).includes(line), line.slice(0, 40));
  assert.doesNotMatch(text(few), /not shown/);
  const many = await fx.research({ question: 'Many open points?', scope: 'Public', sourceUrls: [url] });
  const lines = text(many).split('\n'), count = start => lines.filter(line => line.startsWith(start)).length;
  assert.ok(text(many).length < 24000, String(text(many).length));
  const [, findings, gaps] = /(\d+) findings and (\d+) gaps are not shown here/.exec(text(many));
  assert.deepEqual([count('- unverified: ') + Number(findings), count('Gap: ') + Number(gaps)], [90, 90]);
  assert.ok(count('- unverified: ') > 3 && count('Gap: ') > 3);
  assert.ok(lines.every(line => !line.startsWith('- unverified: ') || line.endsWith(long)), 'a shown finding is whole');
  assert.match(text(many), /scout_brief_read/);
});

test('many large pages from a search stay available; one that is missing on the web costs only itself', enabled, async t => {
  const pages = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`https://docs.example/part-${i}`, manual(20000) + `\nPart ${i} ends with the code word ${'abcdefghi'[i]}${i}${i}.`]));
  const urls = [...Object.keys(pages), 'https://docs.example/gone'];
  assert.ok(JSON.stringify(pages).length > 10 * 1024 * 1024);
  const found = [];
  const fx = await chain(t, { ...big, pages, script: ({ turn, last, context }) => {
    if (turn === 1) return { name: 'research_search', arguments: { query: 'parts of the manual' } };
    if (turn === 2) return urls.map(url => ({ name: 'research_fetch', arguments: { url } }));
    if (turn === 3) {
      const results = context.messages.filter(message => message.role === 'toolResult' && message.toolName === 'research_fetch');
      assert.deepEqual(results.map(message => message.isError), [...Array(9).fill(false), true]);
      return results.slice(0, 9).map(message => JSON.parse(message.content[0].text)).map(page => ({ name: 'research_read', arguments: { sourceId: page.id, start: page.lines, end: page.lines } }));
    }
    if (turn === 4) {
      const reads = context.messages.filter(message => message.role === 'toolResult' && message.toolName === 'research_read').map(message => JSON.parse(message.content[0].text));
      found.push(...reads.map(read => read.passage));
      return { name: 'research_brief', arguments: { questions: [], doneWhen: 'All parts.', gaps: [], findings: reads.map(read => (
        { claim: read.passage, status: 'supported', reason: 'Stated.', citations: [{ sourceId: read.id, start: read.start, end: read.end, quote: read.passage }] })) } };
    }
    assert.equal(last.saved, true);
    return 'All nine code words were found.';
  } });
  const result = await fx.research({ question: 'Which code words end the parts?', scope: 'The manual' });
  assert.match(text(result), /^All nine code words were found\./, text(result).slice(0, 800));
  assert.deepEqual(found, Object.values(pages).map(page => page.split('\n').at(-1)));
  assert.equal(result.details.briefReference && JSON.parse(await readFile(result.details.briefPath, 'utf8')).findings.length, 9);
});

// A model that reads on for as long as it may. With only research_brief left it saves what it has.
const reader = (url, { supplied, seen, failAbove = Infinity } = {}) => ({ turn, tools, last, context }) => {
  if (Math.ceil(JSON.stringify(context).length / 4) > failAbove) return { content: [], stopReason: 'error', errorMessage: 'prompt is too long' };
  if (turn === 1) return supplied ? { name: 'research_supplied', arguments: {} } : { name: 'research_fetch', arguments: { url } };
  if (last.saved) return 'The answer from the part that was read.';
  if (turn === 2) seen.page = supplied ? last.pages[0].rest.sourceId : last.id;
  if (last.passage) seen.offset = last.nextOffset;
  seen.quote ??= last.passage && /Section \d+\. Plain manual text\./.exec(last.passage)[0];
  if (tools.includes('research_read')) { seen.reads = (seen.reads ?? 0) + 1; return { name: 'research_read', arguments: { sourceId: seen.page, start: 1, end: 30000, offset: seen.offset ?? 0 } }; }
  assert.deepEqual(tools, ['research_brief']);
  const line = Number(/\d+/.exec(seen.quote)[0]);
  return { name: 'research_brief', arguments: { questions: [], doneWhen: 'Read enough.', gaps: ['The rest of the page was not read.'],
    findings: [{ claim: 'The manual has plain text.', status: 'supported', reason: 'Seen.', citations: [{ sourceId: seen.page, start: line, end: line, quote: seen.quote }] }] } };
};

test('a model that only reads must save its brief while the allowance and its own window still have room for it', enabled, async t => {
  const url = 'https://docs.example/manual', pages = { [url]: manual(24000) };
  for (const [name, options, failAbove, least] of [
    ['the usual allowance', {}, undefined, [4, 3]],
    ['few calls', { settings: { PI_SCOUT_MAX_CALLS: '6' } }, undefined, [2, 2]],
    ['a small window', { ...big, model: { contextWindow: 32768, maxTokens: 4096 } }, 32768 - 4096, [2, 1]],
  ]) for (const supplied of [false, true]) {
    const seen = {};
    const fx = await chain(t, { pages, ...options, script: reader(url, { supplied, seen, failAbove }) });
    const result = await fx.research({ question: 'What does the manual say?', scope: 'The manual', ...(supplied ? { sourceUrls: [url] } : {}) });
    const said = `${name}, ${supplied ? 'given pages' : 'search'}: ${text(result).slice(0, 600)}`;
    assert.equal(result.details.stopped, undefined, said);
    assert.equal(result.isError, undefined, said);
    assert.match(text(result), /Evidence-cited findings: 1;/, said);
    assert.ok(seen.reads >= least[Number(supplied)], `${seen.reads} reads; ${said}`);
  }
});

// A sensible model with little of the allowance left, as after two or three searches for the same request: it searches,
// opens the pages one after the other, saves what it read and answers. A tool that is taken away is not missed.
const sensible = (plan, seen) => {
  const pages = new Map();
  return ({ tools, context, last }) => {
    for (const message of context.messages) {
      if (message.role !== 'toolResult' || message.isError || !message.content[0].text.startsWith('{')) continue;
      const value = JSON.parse(message.content[0].text);
      if (value.preview) pages.set(value.locator, { sourceId: value.id, start: 1, end: 1, quote: value.preview.split('\n')[0].slice(0, 9) });
      for (const page of value.pages ?? []) if (page.passages?.length) pages.set(page.url, { sourceId: page.passages[0].sourceId, start: 1, end: 1, quote: (page.passages[0].text ?? page.passages[0].excerpts[0].quote ?? page.passages[0].excerpts[0].text).slice(0, 9) });
    }
    seen.push(...[last?.nextOffset].filter(Boolean));
    if (last?.saved) return 'The answer from the pages that were read.';
    const next = plan[0];
    if (next && tools.includes(next.name)) return plan.shift();
    return { name: 'research_brief', arguments: { questions: [], doneWhen: 'Every page is read.', gaps: pages.size ? [] : ['No page could be read.'],
      findings: [...pages].map(([url, citation]) => ({ claim: `Read ${url}`, status: 'supported', reason: 'Seen.', citations: [citation] })) } };
  };
};

test('with little of the allowance left a search still reads, saves and answers: only the parts it shows get smaller', enabled, async t => {
  const url = n => `https://docs.example/part-${n}`, fetch = n => ({ name: 'research_fetch', arguments: { url: url(n) } });
  const find = { name: 'research_search', arguments: { query: 'manual' } }, given = { name: 'research_supplied', arguments: {} };
  const chinese = Array.from({ length: 2500 }, (_, i) => `第${i + 1}节。这一行说明检查点保留多久,以及谁可以更改它,还有其他的说明文字。😀`).join('\n');
  // The amounts are those with which version 4 finished the same work, and four calls are the fewest for a search.
  for (const [name, page, plan, pages, settings] of [
    ['search, one page', manual(2500), [find, fetch(0)], 1, { PI_SCOUT_MAX_TOKENS: '35000' }],
    ['search, one page in Chinese', chinese, [find, fetch(0)], 1, { PI_SCOUT_MAX_TOKENS: '35000' }],
    ['search, two pages', chinese, [find, fetch(0), fetch(1)], 2, { PI_SCOUT_MAX_TOKENS: '50000' }],
    ['search, three pages', chinese, [find, fetch(0), fetch(1), fetch(2)], 3, { PI_SCOUT_MAX_TOKENS: '70000' }],
    ['a known page', chinese, [fetch(0)], 1, { PI_SCOUT_MAX_TOKENS: '30000' }],
    ['a given page', chinese, [given], 1, { PI_SCOUT_MAX_TOKENS: '35000' }],
    ['four calls', manual(2500), [find, fetch(0)], 1, { PI_SCOUT_MAX_CALLS: '4' }],
  ]) {
    const fx = await chain(t, { settings, script: sensible([...plan], []), pages: Object.fromEntries(Array.from({ length: pages }, (_, n) => [url(n), page])) });
    const result = await fx.research({ question: 'How long are checkpoints kept? 检查点保留多久', scope: 'The manual', ...(plan[0] === given ? { sourceUrls: [url(0)] } : {}) });
    const said = `${name}: ${text(result).slice(0, 700)}`;
    assert.equal(result.isError, undefined, said);
    assert.equal(result.details.researchStatus, 'complete', said);
    assert.equal(JSON.parse(await readFile(result.details.briefPath, 'utf8')).findings.length, pages, said);
  }
});

test('with little of the allowance left many given pages still end in a brief: the first are shown, the others are named', enabled, async t => {
  for (const [links, tokens] of [[100, '45000'], [100, '35000'], [30, '35000'], [12, '30000'], [6, '30000']]) {
    const urls = Array.from({ length: links }, (_, n) => `https://docs.example/part-${n}`);
    let shown;
    const fx = await chain(t, { settings: { PI_SCOUT_MAX_TOKENS: tokens }, pages: Object.fromEntries(urls.map(url => [url, manual(200)])), script: ({ turn, last }) => {
      if (turn === 1) return { name: 'research_supplied', arguments: {} };
      if (last.saved) return 'The answer.';
      shown = last.pages.filter(page => page.passages?.length);
      return { name: 'research_brief', arguments: { questions: [], doneWhen: 'Read.', gaps: [], findings: shown.map(({ url, passages: [{ excerpts }] }) =>
        ({ claim: url, status: 'supported', reason: 'Seen.', citations: [{ excerptId: excerpts.find(({ id }) => id).id }] })) } };
    } });
    const result = await fx.research({ question: 'What does the manual say?', scope: 'The manual', sourceUrls: urls });
    const said = `${links} links, ${tokens} tokens: ${text(result).slice(0, 700)}`;
    assert.equal(result.isError, undefined, said);
    const { findings, gaps } = JSON.parse(await readFile(result.details.briefPath, 'utf8'));
    assert.deepEqual(findings.map(({ claim }) => claim), urls.slice(0, shown.length), said);
    if (shown.length < links) assert.ok(gaps.some(gap => gap.startsWith(`${links - shown.length} of ${links} supplied pages were not shown to the model:`)), said);
  }
});

test('a part of a long page gets smaller before it is left out, and says where to read on', enabled, async t => {
  const url = 'https://docs.example/manual', parts = [];
  const fx = await chain(t, { pages: { [url]: manual(2500) }, settings: { PI_SCOUT_MAX_TOKENS: '80000' }, script: ({ turn, last, tools }) => {
    if (turn === 1) return { name: 'research_fetch', arguments: { url } };
    if (last.saved) return 'The answer.';
    if (last.passage) parts.push(last);
    if (tools.includes('research_read')) return { name: 'research_read', arguments: { sourceId: last.id, start: 1, end: 2500, offset: last.nextOffset ?? 0 } };
    const [{ id: sourceId }] = parts;
    return { name: 'research_brief', arguments: { questions: [], doneWhen: 'Read.', gaps: [], findings: [{ claim: 'Plain text.', status: 'supported', reason: 'Seen.', citations: [{ sourceId, start: 1, end: 1, quote: 'Section 1.' }] }] } };
  } });
  const result = await fx.research({ question: 'What does the manual say?', scope: 'The manual' });
  assert.equal(result.details.researchStatus, 'complete', text(result).slice(0, 700));
  const sizes = parts.map(part => part.passage.length);
  assert.ok(sizes.some(size => size >= 4000 && size < 24000), String(sizes));
  // The parts follow each other without a gap.
  assert.equal(parts.map(part => part.passage).join(''), manual(2500).slice(0, sizes.reduce((sum, size) => sum + size, 0)));
  assert.ok(parts.every(part => part.nextOffset && part.charactersLeft));
});

test('many reads at once cannot use up the room for the brief: what does not fit is named and left out', enabled, async t => {
  const url = 'https://docs.example/manual', refused = /^Not shown: what is left of the research allowance .* Save research_brief now/;
  const fx = await chain(t, { pages: { [url]: manual(24000) }, script: ({ turn, last, tools, context }) => {
    if (turn === 1) return { name: 'research_fetch', arguments: { url } };
    if (turn === 2) return Array.from({ length: 24 }, (_, i) => ({ name: 'research_read', arguments: { sourceId: last.id, start: 1 + 400 * i, end: 24000 } }));
    if (turn === 3) {
      const reads = context.messages.filter(message => message.role === 'toolResult' && message.toolName === 'research_read');
      const shown = reads.filter(read => !read.isError).map(read => JSON.parse(read.content[0].text)), left = reads.filter(read => read.isError);
      assert.ok(shown.length >= 4 && left.length >= 4 && shown.length + left.length === 24, `${shown.length} shown, ${left.length} left out`);
      assert.ok(left.every(read => refused.test(read.content[0].text)), left[0].content[0].text);
      assert.deepEqual(tools, ['research_brief']);
      const quote = `Section ${shown[0].start}. Plain manual text.`;
      return { name: 'research_brief', arguments: { questions: [], doneWhen: 'Read enough.', gaps: ['Most of the page was not read.'],
        findings: [{ claim: 'Plain text.', status: 'supported', reason: 'Seen.', citations: [{ sourceId: shown[0].id, start: shown[0].start, end: shown[0].start, quote }] }] } };
    }
    return 'The answer from the part that was read.';
  } });
  const result = await fx.research({ question: 'What does the manual say?', scope: 'The manual' });
  assert.equal(result.isError, undefined, text(result) + fx.stderr());
  assert.equal(result.details.stopped, undefined);
  assert.match(text(result), /Evidence-cited findings: 1;/);
});

test('work that is saved is delivered when the model fails, or its last answer is cut, after that', enabled, async t => {
  const url = 'https://docs.example/short', quote = 'Records are kept for 37 days.';
  const unfinished = [/- supported: 37 days\./, /Gap: The model stopped before the research was finished\./];
  for (const [end, status, said] of [
    [{ content: [], stopReason: 'error', errorMessage: 'private diagnostic' }, 'incomplete', unfinished],
    [{ content: [], stopReason: 'length' }, 'incomplete', unfinished],
    [{ content: [], stopReason: 'stop' }, 'incomplete', unfinished],
    [{ content: [{ type: 'text', text: 'The records are ke' }], stopReason: 'length' }, 'complete', [/^The records are ke\n\n\[The answer ends here because the model reached its output limit\. The saved brief is whole\.\]/]],
  ]) {
    const fx = await chain(t, { ...big, pages: { [url]: quote }, script: ({ turn, last }) => turn === 1 ? { name: 'research_fetch', arguments: { url } }
      : last.saved ? end : { name: 'research_brief', arguments: { questions: [], doneWhen: 'Found.', gaps: [],
        findings: [{ claim: '37 days.', status: 'supported', reason: 'Stated.', citations: [{ sourceId: last.id, start: 1, end: 1, quote }] }] } } });
    const result = await fx.research({ question: 'How long?', scope: 'The page' });
    assert.equal(result.isError, undefined, text(result));
    assert.equal(result.details.researchStatus, status);
    assert.equal(JSON.parse(await readFile(result.details.briefPath, 'utf8')).findings.length, 1);
    for (const pattern of said) assert.match(text(result), pattern);
    assert.doesNotMatch(JSON.stringify(result), /private diagnostic/);
  }
  // Without anything saved the cause is reported as before.
  const fx = await chain(t, { ...big, pages: { [url]: quote }, script: ({ turn }) => turn === 1 ? { name: 'research_fetch', arguments: { url } } : { content: [], stopReason: 'error' } });
  assert.equal((await fx.research({ question: 'How long?', scope: 'The page' })).details.failure.code, 'MODEL_REQUEST_FAILED');
});

test('a model that can write only a little per answer is told so, and a brief that was cut is written again shorter', enabled, async t => {
  const url = 'https://docs.example/short', quote = 'Records are kept for 37 days.';
  const run = async maxTokens => {
    const prompts = [];
    const fx = await chain(t, { pages: { [url]: quote }, model: { maxTokens }, script: ({ turn, last, context }) => {
      prompts.push(JSON.stringify(context.systemPrompt ?? context.messages[0]));
      if (turn === 1) return { name: 'research_fetch', arguments: { url } };
      if (turn === 2) return { stopReason: 'length', content: [{ type: 'toolCall', id: 'cut', name: 'research_brief', arguments: { questions: [], doneWhen: 'Found.', findings: [{ claim: '37 da' }] } }] };
      if (last.saved) return 'They are kept for 37 days.';
      assert.match(last, /"research_brief" was not executed: the response hit the output token limit/);
      return { name: 'research_brief', arguments: { questions: [], doneWhen: 'Found.', gaps: [],
        findings: [{ claim: '37 days.', status: 'supported', reason: 'Stated.', citations: [{ sourceId: `web-${digest(url).slice(0, 20)}-${digest(quote).slice(0, 20)}`, quote }] }] } };
    } });
    const result = await fx.research({ question: 'How long?', scope: 'The page' });
    assert.equal(result.details.researchStatus, 'complete', text(result) + fx.stderr());
    return prompts[0];
  };
  assert.match(await run(4096), /One answer of yours can have 4096 tokens\. A longer brief is cut and not saved: write a shorter one\./);
  assert.doesNotMatch(await run(128000), /128000/);
});

test('a brief that was refused and not corrected still reaches the conversation, without the citations that did not hold', enabled, async t => {
  const url = 'https://docs.example/short', page = 'Records are kept for 37 days.\n' + 'Every word of this very long sentence counts. '.repeat(5).trim();
  const fx = await chain(t, { ...big, pages: { [url]: page }, script: ({ turn, last }) => {
    if (turn === 1) return { name: 'research_fetch', arguments: { url } };
    if (turn > 2) { assert.match(last, /findings\[1\]\.citations\[0\]\.quote: Use an exact excerpt of at most 25 words/); return 'I give up.'; }
    const finding = (claim, line) => ({ claim, status: 'supported', reason: 'Stated.', citations: [{ sourceId: last.id, start: line, end: line, quote: page.split('\n')[line - 1] }] });
    return { name: 'research_brief', arguments: { questions: [], doneWhen: 'Found.', gaps: [], findings: [finding('They are kept for 37 days.', 1), finding('Every word counts.', 2)] } };
  } });
  const result = await fx.research({ question: 'How long?', scope: 'The page' });
  assert.match(text(result), /Evidence-cited findings: 1; unverified findings: 1\./, text(result));
  for (const line of ['- supported: They are kept for 37 days.', '- unverified: Every word counts.', 'Gap: The last draft was refused and not corrected.'])
    assert.ok(text(result).includes(line), line);
  assert.equal(JSON.parse(await readFile(result.details.briefPath, 'utf8')).findings[0].citations[0].locator, url);
});

test('a brief that the output limit cut, and that the model does not write again, keeps every finding that was complete', enabled, async t => {
  const url = 'https://docs.example/short', page = 'Records are kept for 37 days.\nThe log is kept for one year. 日志😀';
  const finding = (claim, quote) => ({ claim, status: 'supported', reason: 'Stated 😀.', citations: [{ sourceId: `web-${digest(url).slice(0, 20)}-${digest(page).slice(0, 20)}`, quote }] });
  const first = finding('They are kept for 37 days.', 'kept for 37 days'), draft = { questions: ['Which log? 日志'], doneWhen: 'Found.', findings: [first, finding('The log is kept for 12 months.', 'kept for one year')], gaps: [] };
  // Pi does not run such a call. This is what it keeps of it.
  const cut = { stopReason: 'length', content: [{ type: 'toolCall', id: 'cut', name: 'research_brief', arguments: {},
    argumentsError: `Unterminated string in JSON\n\nReceived arguments:\n${JSON.stringify(draft).split('2 months')[0]}` }] };
  const run = async then => {
    const fx = await chain(t, { pages: { [url]: page }, script: ({ turn, last }) => turn === 1 ? { name: 'research_fetch', arguments: { url } } : then(turn - 1, last) });
    const result = await fx.research({ question: 'How long?', scope: 'The page' });
    assert.equal(result.details.researchStatus, 'incomplete', text(result) + fx.stderr());
    return { result, brief: JSON.parse(await readFile(result.details.briefPath, 'utf8')) };
  };
  const provider = () => { throw Error('fixture: the provider is down'); };
  for (const end of [() => 'I give up.', provider]) {
    const { result, brief } = await run(turn => turn === 1 ? cut : end());
    assert.deepEqual(brief.findings.map(({ claim, status, citations }) => [claim, status, citations[0].quote]), [[first.claim, 'supported', 'kept for 37 days']]);
    assert.deepEqual([brief.questions, brief.doneWhen], [draft.questions, 'Found.']);
    assert.match(text(result), /Gap: The last draft was cut by the output limit of the model\. What it was writing at the end is left out\./);
    assert.doesNotMatch(text(result), /refused|for 1/);
  }
  // The cut call is an update: the saved brief stays, and what was complete lies beside it.
  const { result, brief } = await run(turn => turn === 1 ? { name: 'research_brief', arguments: { ...draft, findings: [first] } } : turn === 2 ? cut : 'I give up.');
  assert.deepEqual([brief.findings.length, brief.gaps], [1, []]);
  const [, path] = left.exec(text(result)) ?? assert.fail(text(result));
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).findings.map(({ claim }) => claim), [first.claim]);
  // A finding that was closed before the cut is complete. One that was not is left out, wherever the cut falls.
  const last = JSON.stringify({ questions: [], doneWhen: 'Found.', findings: draft.findings }).slice(0, -2);
  for (const [raw, findings] of [[last, 2], [`${last},`, 2], [`${last}]`, 2], [`${last}],"ga`, 2], [`${last}],"gaps":`, 2], [`${last}],"gaps":["Only a pa`, 2], [`${last}],"gaps":["One.","T`, 2],
    [last.slice(0, -1), 1], [last.slice(0, -2), 1], [last.slice(0, -3), 1], [`${last},{"claim":"A {third}`, 2], [`${last},{"claim":"A third","rea`, 2]]) {
    const { brief } = await run(turn => turn === 1 ? { stopReason: 'length', content: [{ type: 'toolCall', id: 'cut', name: 'research_brief', arguments: {},
      argumentsError: `Unterminated string in JSON\n\nReceived arguments:\n${raw}` }] } : 'I give up.');
    assert.deepEqual(brief.findings.map(({ claim, status }) => [claim, status]), draft.findings.slice(0, findings).map(({ claim }) => [claim, 'supported']), raw.slice(-30));
  }
});

test('an update that was refused and not corrected lies in a file that the result names; the saved brief stays as it was', enabled, async t => {
  const url = 'https://docs.example/short', page = 'Records are kept for 37 days.\nThe log is kept for one year. 日志😀';
  const finding = (id, claim, quote) => ({ claim, status: 'supported', reason: 'Stated.', citations: [{ sourceId: id, quote }] });
  let id, update;
  const fx = await chain(t, { ...big, pages: { [url]: page }, script: ({ turn, last }) => {
    if (turn === 1) return { name: 'research_fetch', arguments: { url } };
    if (turn === 2) { id = last.id; return { name: 'research_brief', arguments: { questions: [], doneWhen: 'Found.', gaps: [], findings: [finding(id, 'They are kept for 37 days.', 'kept for 37 days')] } }; }
    if (turn === 3) {
      update = { questions: ['Which log? 😀'], doneWhen: 'Both are found.', gaps: ['x'.repeat(300000)], findings: [finding(id, 'They are kept for 37 days.', 'kept for 37 days'), finding(id, 'The log: one year.', 'kept for two years')] };
      return { name: 'research_brief', arguments: update };
    }
    assert.match(last, /findings\[1\]\.citations\[0\]/);
    return 'I give up.';
  } });
  const result = await fx.research({ question: 'How long?', scope: 'The page' });
  const brief = JSON.parse(await readFile(result.details.briefPath, 'utf8'));
  assert.deepEqual([brief.findings.length, brief.gaps, fx.entries[0].data.researchIssue], [1, [], 'BRIEF_UPDATE_REJECTED']);
  const [, path] = left.exec(text(result)) ?? assert.fail(text(result));
  const kept = JSON.parse(await readFile(path, 'utf8'));
  assert.deepEqual([kept.question, kept.scope, kept.questions, kept.gaps, kept.findings.map(({ claim }) => claim)],
    ['How long?', 'The page', update.questions, update.gaps, update.findings.map(({ claim }) => claim)]);
  assert.equal(kept.findings[1].citations[0].quote, 'kept for two years');
  assert.ok(JSON.stringify(result.details).length < 10000, 'the session holds no copy');
});
