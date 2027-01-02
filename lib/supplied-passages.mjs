import { setImmediate } from 'node:timers/promises';
import { splitsSurrogatePair } from './catalog.mjs';

// Each retained passage is an exact substring. Offsets refer to the decoded
// source, while citation line numbers refer to the retained passage itself.
const common = new Set('the and are with for from that what this does source supplied official documentation using only pages'.split(' '));
// The longest passage: 1,200 characters and 180 on both sides.
export const PASSAGE = 1560;
/** The `count` parts of a text that fit the question best, in the order of the text. */
export function selectPassages(...args) {
  const steps = selecting(...args);
  for (;;) { const { done, value } = steps.next(); if (done) return value; }
}
/** The same for the program that Pi runs in: a long question about a large page takes seconds, and other work goes on. */
export async function selectPassagesInSteps(text, question, count, signal) {
  const steps = selecting(text, question, count);
  for (;;) {
    const { done, value } = steps.next();
    if (done) return value;
    await setImmediate();
    signal?.throwIfAborted();
  }
}
function* selecting(text, question, count = 4) {
  if (typeof text !== 'string' || !text.trim()) return [];
  if (text.length <= 2400) return [{ offset: 0, text }];
  const words = question.toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu) ?? [];
  const terms = [...new Set(words)].filter(term => !common.has(term)).slice(0, 640);
  const repeated = new Set(terms.filter(term => words.indexOf(term) !== words.lastIndexOf(term)));
  const whole = at => splitsSurrogatePair(text, at) ? at - 1 : at;
  const windows = [];
  for (let start = 0; start < text.length; ) {
    let end = whole(Math.min(start + 1200, text.length));
    if (end < text.length) {
      // Look for a line break only here. In a page without any, a search back to its start takes many seconds.
      const boundary = text.slice(start + 601, end).lastIndexOf('\n');
      if (boundary >= 0) end = start + 601 + boundary + 1;
    }
    const body = text.slice(start, end).toLowerCase();
    windows.push({ start, end, hits: terms.filter(term => body.includes(term)) });
    start = end;
    if (windows.length % 32 === 0) yield;
  }
  const frequencies = new Map();
  for (const { hits } of windows) for (const term of hits) frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
  for (const w of windows) w.score = w.hits.reduce((sum, term) => sum + Math.log1p(windows.length / frequencies.get(term)), 0);
  windows.sort((a,b) => b.score - a.score || a.start - b.start);
  const selected = windows.slice(0, count);
  // For comparison requests, protect the better matches and give a short
  // exception to a recurring subject a chance. This is a lead, never a verdict.
  if (repeated.size && windows.length > count && /\b(compare|versus|against|differences?|contrast|exceptions?)\b/i.test(question)) {
    const contrary = windows.find(w => {
      if (!w.hits.some(t => repeated.has(t))) return false;
      const region = text.slice(w.start, w.end).toLowerCase();
      for (const m of region.matchAll(/(?:^|\n)[ \t]*(?:no|without|except|never|not)[ \t]+([\p{L}\p{N}_-]+)/gu))
        if (repeated.has(m[1])) return true;
      return false;
    });
    if (contrary && !selected.includes(contrary)) selected[count - 1] = contrary;
  }
  return selected.sort((a,b) => a.start - b.start).map(w => {
    const offset = whole(Math.max(0, w.start - 180));
    // A copy: a slice of a string would hold the whole page in memory.
    return { offset, text: Buffer.from(text.slice(offset, whole(w.end + 180))).toString() };
  }).filter(p => p.text.trim());
}

/** How many characters of the text these passages show. Neighbouring passages overlap. */
export function shownCharacters(passages) {
  let shown = 0, end = 0;
  for (const { offset, text } of passages) { shown += offset + text.length - Math.max(end, offset); end = offset + text.length; }
  return shown;
}

// Only compare an unambiguous requested release to an explicitly versioned
// locator. Never infer a document version from numbers inside sample code.
export function differentRelease(url, question) {
  const versions = value => [...new Set(Array.from(value.matchAll(/\bv?(\d+\.\d+\.\d+)\b/gi), m => m[1]))];
  const wanted = versions(question), supplied = versions(new URL(url).pathname);
  return wanted.length === 1 && supplied.length === 1 && wanted[0] !== supplied[0]
    ? `Requested release ${wanted[0]}, supplied locator identifies ${supplied[0]}.` : undefined;
}

// Enough to read on in a long page and to repair a brief. The person's own allowance applies as well.
export const SUPPLIED_CALLS = 12;
const bytes = value => Buffer.byteLength(JSON.stringify(value, (key, part) => key === 'details' ? undefined : part) ?? '');
/**
 * Counts the model calls of one request and keeps room for its end: the brief and the answer.
 * A model that reads on for as long as it may would otherwise lose everything it has read.
 */
export function modelBudget(bridge, { most = SUPPLIED_CALLS, allowance, model } = {}) {
  let calls = 0, exhausted = false, used = 0, context = 0, fresh = 0, rate = 1;
  const output = Math.min(model?.maxTokens ?? 8192, 8192);
  // The host counts three bytes for a token, and a full answer, before it lets a request go. What the provider then
  // measures is usually less: `rate` of it. A brief is hardly longer than half of all that the model has seen.
  const room = requests => {
    const written = output + Math.min(output, context / 2);
    const window = (model?.contextWindow ?? Infinity) - written;
    const tokens = ((allowance?.tokens ?? Infinity) - used - written) / ((requests - 1) * rate + 1);
    return 3 * (Math.min(window, tokens) - context) - fresh;
  };
  return {
    get calls() { return calls; },
    get exhausted() { return exhausted; },
    /** Counts a tool result that goes into the next request. */
    add(size) { fresh += size; },
    /** How many bytes can be shown now, so that this number of requests can still follow? */
    room,
    /** Can the model read one more part that is worth its request, save its brief and answer, or correct the brief? */
    readsOn: () => calls + 3 <= Math.min(most, allowance?.calls ?? Infinity) && room(3) >= 8000,
    async request(value, signal) {
      signal?.throwIfAborted();
      if (calls >= most) { exhausted = true; throw Error('Supplied-page model budget reached'); }
      calls++; fresh = 0; context = bytes(value) / 3 + 256;
      const message = await bridge.request(value, signal);
      const { totalTokens, output: written = 0 } = message?.usage ?? {};
      rate = totalTokens > written ? Math.min(1, (totalTokens - written) / context) : 1;
      used += totalTokens > 0 ? totalTokens : context + output;
      context += bytes(message) / 3;
      return message;
    },
  };
}
