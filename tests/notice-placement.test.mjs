import test from 'node:test';
import assert from 'node:assert/strict';
import { briefReference, referenceNotice, destinationIdentity } from '../lib/brief-reference.mjs';
import { placeReferenceNotice, audience, guardScoutHistory } from '../lib/notice-placement.mjs';

// Synthetic Pi context messages and branch entries; no SDK, model, Docker or brief file is involved.
const first = briefReference('owner', 'a'.repeat(64), 100), second = briefReference('owner', 'b'.repeat(64), 120);
const KINDS = { worker: { notice: 'scout-worker-context', entry: 'scout-worker-brief', tool: 'scout_research',
  details: reference => ({ researchStatus: 'complete', briefSha256: reference.sha256, briefReference: reference, semanticApproval: false }) },
  local: { notice: 'scout-brief-context', entry: 'scout-brief', tool: 'research_brief',
    details: reference => ({ saved: true, reference, semanticApproval: false }) } };
const entry = (kind, reference, data = {}) => ({ type: 'custom', customType: `${KINDS[kind].entry}-v2`, data: { reference, researchStatus: 'complete', ...data } });
const user = content => ({ role: 'user', content, timestamp: 1 });
const assistant = (...calls) => ({ role: 'assistant', stopReason: calls.length ? 'toolUse' : 'stop', timestamp: 1,
  content: calls.length ? calls.map(([id, name]) => ({ type: 'toolCall', id, name, arguments: {} })) : [{ type: 'text', text: 'Reply' }] });
const toolResult = (toolCallId, toolName, details, isError = false, timestamp = 1) => ({ role: 'toolResult', toolCallId, toolName,
  content: [{ type: 'text', text: 'Fixture output' }], details, isError, timestamp });
const saved = (kind, reference, id = 'save', timestamp = 1) => toolResult(id, KINDS[kind].tool, KINDS[kind].details(reference), false, timestamp);
const place = (messages, entries, kind = 'worker') => placeReferenceNotice(messages, entries, kind).messages;
const position = (messages, kind = 'worker') => messages.findIndex(message => message.role === 'custom' && message.customType === KINDS[kind].notice);
const without = (messages, kind = 'worker') => messages.filter(message => message.customType !== KINDS[kind].notice);

test('the notice keeps one position and an unchanged prefix while later requests grow after the originating result', () => {
  // Regression for the request prefix. Before this helper both context handlers re-appended the notice as
  // the last message of every request, so it moved on every turn. Returning to that tail placement in
  // lib/notice-placement.mjs fails the position assertions below.
  for (const kind of ['worker', 'local']) {
    const entries = [entry(kind, first)];
    const turn = [user('Research this'), assistant(['save', KINDS[kind].tool]), saved(kind, first, 'save', 42)];
    const requests = [turn,
      [...turn, assistant(), user('Continue')],
      [...turn, assistant(), user('Continue'), assistant(['read', 'read']), toolResult('read', 'read'), user('And then?')]];
    const placed = requests.map(messages => place(messages, entries, kind));
    for (const [index, messages] of placed.entries()) {
      assert.equal(position(messages, kind), 3, 'The notice directly follows the tool result that saved the brief');
      assert.deepEqual(messages.slice(0, 3), placed[0].slice(0, 3), 'Earlier conversation is unchanged from request to request');
      // The whole inserted message is identical on every request: its timestamp is the originating result's, not the clock's.
      assert.deepEqual(messages[3], { role: 'custom', customType: KINDS[kind].notice,
        content: referenceNotice(entries, kind), display: false, timestamp: 42 });
      assert.deepEqual(without(messages, kind), requests[index], 'No conversation message is dropped, copied or reordered');
    }
    assert.deepEqual(place([...placed[1], assistant()], entries, kind), [...placed[1], assistant()], 'A carried-over notice is replaced in place');
  }
});

test('the notice never separates tool results of one assistant turn', () => {
  const entries = [entry('worker', first)];
  const scout = saved('worker', first), other = toolResult('read', 'read'), last = toolResult('list', 'ls');
  for (const results of [[scout, other, last], [other, scout, last], [other, last, scout]]) {
    const turn = [user('Research this'), assistant(['save', 'scout_research'], ['read', 'read'], ['list', 'ls']), ...results];
    for (const later of [[], [assistant(), user('Continue')]]) {
      const messages = place([...turn, ...later], entries);
      assert.equal(position(messages), 5, 'After the whole run of results, wherever the Scout result sits in it');
      assert.deepEqual(messages.slice(2, 5), results);
      assert.deepEqual(without(messages), [...turn, ...later]);
    }
  }
  // Only tool results extend the run: any other message directly after it follows the notice, whatever its role.
  const turn = [user('Research this'), assistant(['save', 'scout_research']), scout];
  for (const follower of [{ role: 'custom', customType: 'another-extension', content: 'Note', display: true, timestamp: 1 },
    { role: 'bashExecution', command: 'ls', output: '', exitCode: 0, cancelled: false, truncated: false, timestamp: 1 },
    { role: 'branchSummary', summary: 'Abandoned branch', fromId: 'entry', timestamp: 1 },
    { role: 'compactionSummary', summary: 'Earlier work', tokensBefore: 10, timestamp: 1 }]) {
    const messages = place([...turn, follower, user('Continue')], entries);
    assert.equal(position(messages), 3);
    assert.deepEqual(without(messages), [...turn, follower, user('Continue')]);
  }
});

test('without the originating result the notice leads after summaries and stays there', () => {
  const entries = [entry('worker', first)];
  const summary = { role: 'compactionSummary', summary: 'Earlier work', tokensBefore: 10, timestamp: 1 };
  const branch = { role: 'branchSummary', summary: 'Abandoned branch', fromId: 'entry', timestamp: 1 };
  const system = { role: 'system', content: 'Prompt', timestamp: 1 };
  const kept = toolResult('kept', 'read');
  for (const [lead, later] of [[[summary], [user('Continue')]], [[system, summary, branch, kept], [assistant(), user('Continue')]],
    [[], [user('Start')]], [[], []], [[summary, kept], []]]) {
    const requests = [[...lead, ...later], [...lead, ...later, assistant(['read', 'read']), toolResult('read', 'read')],
      [...lead, ...later, assistant(['read', 'read']), toolResult('read', 'read'), assistant(), user('More')]];
    for (const messages of requests) {
      const placed = place(messages, entries);
      assert.equal(position(placed), lead.length);
      assert.deepEqual(placed.slice(0, lead.length), lead);
      assert.deepEqual(without(placed), messages);
    }
  }
  // A leading notice takes the timestamp of the message before it, or zero when it is first.
  assert.equal(place([{ ...summary, timestamp: 9 }, user('Continue')], entries)[1].timestamp, 9);
  assert.equal(place([user('Start')], entries)[0].timestamp, 0);
  assert.equal(place([], entries)[0].timestamp, 0);
  // A summary later in the conversation is not a leading message.
  assert.equal(position(place([user('Start'), assistant(), branch, user('Continue')], entries)), 0);
  // An unsupported record cannot move the latest valid reference or insert a new prompt.
  for (const kind of ['worker', 'local']) {
    const legacy = [entry(kind, first), { type: 'custom', customType: `${KINDS[kind].entry}-v1`, data: { brief: {}, sha256: first.sha256 } }];
    const messages=[summary, user('Research this'), assistant(['save', KINDS[kind].tool]), saved(kind, first)];
    assert.deepEqual(place(messages,legacy,kind),place(messages,legacy.slice(0,1),kind));
  }
});

test('placement is idempotent, leaves its input untouched and reports no change without a notice', () => {
  const entries = [entry('worker', first)];
  const stale = { role: 'custom', customType: 'scout-worker-context', content: 'obsolete', display: false, timestamp: 1 };
  const foreign = { role: 'custom', customType: 'scout-brief-context', content: 'Other producer', display: false, timestamp: 1 };
  for (const messages of [[user('Research this'), assistant(['save', 'scout_research']), saved('worker', first), assistant(), stale, foreign, user('Continue'), stale],
    [stale, { role: 'compactionSummary', summary: 'Earlier work', tokensBefore: 10, timestamp: 1 }, user('Continue'), foreign]]) {
    const before = structuredClone(messages);
    const once = place(messages, entries);
    assert.deepEqual(messages, before, 'event.messages is never edited in place');
    assert.notEqual(once, messages);
    assert.equal(once.filter(message => message.customType === 'scout-worker-context').length, 1);
    assert.deepEqual(without(once), messages.filter(message => message !== stale), 'Only this producer\'s previous notice is removed');
    assert.deepEqual(place(once, entries), once);
    assert.deepEqual(place(place(once, entries), entries), once);
  }
  const plain = [user('No research yet'), assistant()];
  assert.equal(placeReferenceNotice(plain, [], 'worker'), undefined);
  assert.equal(placeReferenceNotice([], [], 'local'), undefined);
  assert.equal(placeReferenceNotice(plain, [entry('local', first)], 'worker'), undefined, 'Another producer\'s brief is not this notice');
  assert.deepEqual(placeReferenceNotice([...plain, stale], [], 'worker'), { messages: plain });
});

test('a newer brief moves the notice to the newer originating result', () => {
  for (const kind of ['worker', 'local']) {
    const turns = [user('First'), assistant(['one', KINDS[kind].tool]), saved(kind, first, 'one'), assistant(),
      user('Second'), assistant(['two', KINDS[kind].tool]), saved(kind, second, 'two'), assistant()];
    assert.equal(position(place(turns.slice(0, 4), [entry(kind, first)], kind), kind), 3);
    const newer = place(turns, [entry(kind, first), entry(kind, second)], kind);
    assert.equal(position(newer, kind), 7);
    assert.ok(newer[7].content.endsWith(JSON.stringify(second)), 'The notice cites the reference of the result it follows');
    assert.equal(newer.filter(message => message.customType === KINDS[kind].notice).length, 1);
    // The branch decides which brief is current: abandoning the second save returns to the first result.
    assert.equal(position(place(turns, [entry(kind, first)], kind), kind), 3);
    // The same brief saved again is followed at its newest result.
    const again = [...turns, user('Third'), assistant(['three', KINDS[kind].tool]), saved(kind, first, 'three')];
    assert.equal(position(place(again, [entry(kind, first), entry(kind, second), entry(kind, first)], kind), kind), 11);
  }
});

test('each producer follows the branch entry its own notice cites, and the two notices do not disturb each other', () => {
  const turns = [user('Both'), assistant(['one', 'scout_research']), saved('worker', first, 'one'), assistant(),
    user('Save locally'), assistant(['two', 'research_brief']), saved('local', second, 'two'), assistant()];
  const summary = { role: 'compactionSummary', summary: 'Earlier work', tokensBefore: 10, timestamp: 1 };
  const roles = messages => messages.map(message => message.customType ?? message.role);
  // Whichever producer saved last, each notice follows its own producer's newest entry.
  for (const entries of [[entry('worker', first), entry('local', second)], [entry('local', second), entry('worker', first)]]) {
    // package.json loads the local extension before the worker extension, so their handlers run in this order.
    const both = messages => place(place(messages, entries, 'local'), entries, 'worker');
    for (const later of [[], [user('Continue'), assistant()]]) {
      const placed = both([...turns, ...later]);
      assert.deepEqual(roles(placed), ['user', 'assistant', 'toolResult', 'scout-worker-context', 'assistant', 'user', 'assistant', 'toolResult',
        'scout-brief-context', 'assistant', ...roles(later)]);
      assert.ok(placed[3].content.endsWith(JSON.stringify(first)) && placed[3].content === referenceNotice(entries, 'worker'));
      assert.ok(placed[8].content.endsWith(JSON.stringify(second)) && placed[8].content === referenceNotice(entries, 'local'));
      assert.deepEqual(both(placed), placed);
      // Both leading: their order comes from the handler order, not from how far the conversation has grown.
      assert.deepEqual(roles(both([summary, user('Continue'), ...later])).slice(0, 4), ['compactionSummary', 'scout-worker-context', 'scout-brief-context', 'user']);
    }
  }
});

test('only the saving tool\'s own result shapes anchor the notice, including incomplete and withheld results', () => {
  const entries = [entry('worker', first, { researchStatus: 'incomplete' })];
  const anchored = details => position(place([user('Research this'), assistant(['save', 'scout_research']),
    toolResult('save', 'scout_research', details, true), assistant(), user('Continue')], entries));
  // extension/worker.ts: an incomplete result is an error result that still carries details.briefReference.
  assert.equal(anchored({ partialAvailable: true, researchStatus: 'incomplete', briefSha256: first.sha256, briefReference: first }), 3);
  // A destination change withholds the output but returns the reference.
  assert.equal(anchored({ briefReference: first, outputWithheld: true, semanticApproval: false, protectedOnline: false }), 3);
  // Failure and owner-change results carry no reference. Other fields or shapes do not anchor and never throw.
  for (const details of [{ failure: { code: 'BRIEF_MISSING' }, retained: true }, { outputWithheld: true, reason: 'owner-changed' },
    { briefReference: second }, { reference: first }, { briefSha256: first.sha256 }, { briefReference: null }, null, undefined, 'text'])
    assert.equal(anchored(details), 0);
  const turn = (tool, details) => [user('Research this'), assistant(['save', tool]), toolResult('save', tool, details), assistant()];
  assert.equal(position(place(turn('research_brief', KINDS.worker.details(first)), entries)), 0, 'Another tool is not the worker result');
  assert.equal(position(place(turn('scout_research', KINDS.local.details(first)), [entry('local', first)], 'local'), 'local'), 0);
  assert.equal(position(place(turn('research_brief', KINDS.local.details(first)), [entry('local', first)], 'local'), 'local'), 3);
  assert.equal(position(place([{ role: 'custom', customType: 'other', content: 'x', display: true, timestamp: 1, toolName: 'scout_research',
    details: KINDS.worker.details(first) }, user('Continue')], entries)), 0, 'Only tool results anchor');
});

test('a refused call tells another destination what was wrong, in words of the tool schema only', async () => {
  const text = { type: 'string', minLength: 1, maxLength: 4000, description: 'Private wording is fine here' };
  const parameters = { type: 'object', additionalProperties: false, required: ['question', 'scope'], properties: { question: text, scope: text,
    findings: { type: 'array', items: { type: 'object', properties: { status: { enum: ['supported', 'unverified'] } } } } } };
  const handlers = new Map(), pi = { on: (key, fn) => handlers.set(key, [...handlers.get(key) ?? [], fn]), getAllTools: () => [{ name: 'scout_research', parameters }] };
  guardScoutHistory(pi, 'worker');
  handlers.get('session_start')[0]({});
  const said = lines => ({ ...toolResult('c', 'scout_research', {}, true), content: [{ type: 'text',
    text: 'Validation failed for tool "scout_research":\n' + lines.join('\n') + '\n\nReceived arguments:\n{"question":"SECRET"}' }] });
  const ctx = { model: { provider: 'fixture', api: 'local', id: 'one', baseUrl: 'https://one.invalid' }, modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true }) },
    sessionManager: { getBranch: () => [] } };
  const shown = async lines => {
    const { messages } = await handlers.get('context')[0]({ messages: [user('Research'), assistant(['c', 'scout_research']), said(lines)] }, ctx);
    const preparation = { messagesToSummarize: [said(lines)], turnPrefixMessages: [] };
    handlers.get('session_before_compact')[0]({ preparation });
    assert.deepEqual(preparation.messagesToSummarize[0].content, messages.at(-1).content, 'A summary gets the same words');
    return messages.at(-1).content[0].text.split('\n').slice(1);
  };
  const plain = ['  - scope: missing', '  - question: expected at most 4000 characters', '  - scope: expected string, got object',
    '  - findings.112.status: expected one of "supported", "unverified"', '  - findings: expected unique items'];
  assert.deepEqual(await shown(plain), plain);
  const hidden = '  - an unknown field';
  for (const name of ['SECRET: ACME buys Globex on 3 May', 'context', 'findings.patient 4711', 'wording', '患者', 'question: SECRET'])
    assert.deepEqual(await shown([`  - ${name}: unknown field`]), [hidden], name);
  assert.deepEqual(await shown(['  - x', '  - question: expected SECRET', '  - scope: unknown field']), [hidden, hidden, '  - scope: unknown field'], 'A name with line breaks');
  delete pi.getAllTools;
  assert.deepEqual(await shown(['  - scope: missing']), [hidden], 'Without the schema no name is printed');
});

test('history requires the exact Scout destination and current grant, including a change during lookup', async () => {
  const handlers = new Map(), pi = { on(key, fn) { if (!handlers.has(key)) handlers.set(key, []); handlers.get(key).push(fn); } };
  for (const scope of ['local', 'worker', 'reader']) guardScoutHistory(pi, scope);
  const fire = (event, value = {}) => { for (const f of handlers.get(event)) f(value); };
  fire('session_start');
  const model = { provider: 'fixture', api: 'local', id: 'one', baseUrl: 'https://one.invalid' };
  let branch = [], calls = 0, auth = async () => ({ ok: true });
  const ctx = { model, modelRegistry: { getApiKeyAndHeaders: () => { calls++; return auth(); } },
    sessionManager: { getBranch: () => branch } };
  const apply = async messages => {
    for (const fn of handlers.get('context')) messages = (await fn({ messages }, ctx))?.messages ?? messages;
    return messages;
  };
  const ordinary = [user('Keep this instruction.'), assistant(['0','read'])];
  assert.equal(await apply(ordinary), ordinary);
  assert.equal(calls, 0);
  const destination = await destinationIdentity(ctx);
  const target = audience(destination);
  const granted = [entry('worker', first, {destination}), entry('local', second, {destination})];
  branch = granted;
  const cases = [
    ['scout_research', { briefReference: first }],
    ['scout_research', { reusedReference: first, stopped: 'duplicate' }],
    ['research_brief', {reference: second}],
    ['scout_brief_read', {reference: second, excerpt: 'SENSITIVE'}],
    ['research_sources', {scoutAudience: target}],
    ['research_read', {scoutAudience: target}],
    ['scout_research', {scoutAudience: target, failure: true}],
  ];
  const messages = [ordinary[0]];
  for (const [i, [name, details]] of cases.entries()) {
    const req = assistant(['call'+i,name], ['other'+i,'read']);
    req.content[0].arguments = {query:'SENSITIVE request'};
    req.content[1].arguments = {path:'keep.txt'};
    const result = toolResult('call'+i, name, details, !!details.failure);
    result.content[0].text = 'SENSITIVE result';
    result.nestedCalls = [{output:'SENSITIVE nested'}];
    result.structuredContent = 'SENSITIVE structured';
    messages.push(req, result, toolResult('other'+i, 'read', {}));
  }
  const original = structuredClone(messages);
  const assertHidden = (list, expected=messages.length) => {
    assert.doesNotMatch(JSON.stringify(list), /SENSITIVE|[a-f0-9]{64}|scout-worker-context|scout-brief-context/);
    assert.equal(list[0], messages[0]);
    assert.equal(list.length, expected);
    for (let i=1;i<list.length;i+=3) {
      assert.deepEqual(list[i].content[0].arguments,{});
      assert.equal(list[i].content[1], messages[i].content[1]);
      assert.equal(list[i+2],messages[i+2]);
    }
  };
  calls = 0;
  const permitted = await apply(messages);
  assert.equal(calls, 1);
  assert.equal(permitted.filter(m => m.content?.[0]?.text === 'SENSITIVE result').length,cases.length);
  assert.equal(permitted.filter(m => m.content?.[0]?.arguments?.query).length,cases.length);
  ctx.model = {...model,id:'other'};
  assertHidden(await apply(messages));
  ctx.model = model;
  auth = async () => ({ok:true,baseUrl:'https://different.invalid'});
  assertHidden(await apply(messages));
  auth = async () => {throw Error('unavailable');};
  assertHidden(await apply(messages));
  auth = async () => {fire('model_select');return {ok:true};};
  assertHidden(await apply(messages));
  auth = async () => ({ok:true});
  branch=[];
  assertHidden(await apply(messages.slice(0,13)), 13);
  branch=granted;
  const old = assistant(['call0','scout_research']);
  old.content[0].arguments = {question:'orphan'};
  const reused = await apply([old, ...messages]);
  assert.doesNotMatch(JSON.stringify(reused), /orphan/);
  assert.deepEqual(messages, original);
  const compact = {messagesToSummarize: messages, turnPrefixMessages:messages};
  fire('session_before_compact',{preparation:compact});
  assertHidden(compact.messagesToSummarize);
  assertHidden(compact.turnPrefixMessages);
  const saved = messages.map(message => ({type:'message',message}));
  const tree = {userWantsSummary:true, entriesToSummarize:saved.slice()};
  fire('session_before_tree',{preparation:tree});
  assertHidden(tree.entriesToSummarize.map(e=>e.message));
  assert.deepEqual(saved.map(e=>e.message),original);
  for(const event of ['session_before_compact','session_before_tree']) {
    const preparation = event==='session_before_tree' ? {userWantsSummary:true,entriesToSummarize:Object.freeze(saved)} : Object.freeze({messagesToSummarize:messages,turnPrefixMessages:[]});
    assert.deepEqual(handlers.get(event).map(fn => fn({preparation})).filter(Boolean), [{cancel:true}]);
  }
});
