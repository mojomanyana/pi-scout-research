import { branchAuthorization, branchReferences, destinationIdentity, referenceKey, BRIEF_PAGE, MAX_BRIEF_BYTES, readBriefReference } from '../lib/brief-reference.mjs';

import { realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { digest } from '../lib/catalog.mjs';

// A reopened task can ask for an exact historical comparison. Director confirms
// the task, Bookie checks body access. No prior text or URL goes to the worker.
export async function linkedBrief(pi, ctx, args, current) {
  const id = args.refreshFrom;
  if (typeof id !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(id) ||
      args.refresh !== true || !Array.isArray(args.sourceUrls) || !args.sourceUrls.length) return;
  const bounded = async action => {
    let timer;
    try {
      return await Promise.race([action(), new Promise(done => { timer = setTimeout(done, 3000); })]);
    } catch { return undefined; }
    finally { clearTimeout(timer); }
  };
  const chosen = await bounded(async () => {
    const offers = [];
    pi.events.emit('principal:work-view:v1', {version:1, ctx, researchRegistration:id, reply:v=>offers.push(v)});
    const [selected] = offers;
    if (offers.length !== 1 || typeof selected !== 'function' || !await selected() || !current()) return;
    const destination = await destinationIdentity(ctx);
    if (!destination || !current()) return;
    return {selected, destination, session:{version:1, sessionId:ctx.sessionManager.getSessionId(), cwd:realpathSync.native(ctx.cwd)}};
  });
  if (!chosen) return;
  const {selected, destination, session} = chosen;
  // Bookie hands out a long brief in parts. Every part names the hash and size of the whole.
  let text = '', offset = 0, whole, row;
  do {
    const key = {...session, requestId:randomUUID()};
    row = await bounded(() => new Promise(reply => pi.events.emit('bookie:resolve:v1', {
      ...key, reply, maxBytes:BRIEF_PAGE, reference:{kind:'producer',registrationId:id,part:'brief',...(offset ? {offset} : {})}
    })));
    const r = row?.result, ref = r?.references?.[0];
    if (!current() || row?.ok !== true || !Object.keys(key).every(k=>row[k]===key[k]) ||
        r?.status !== 'resolved' || r.untrusted !== true || r.offset !== offset || typeof r.excerpt !== 'string' || !r.excerpt ||
        !Array.isArray(r.references) || r.references.length !== 1 || ref?.kind !== 'bookie-producer' ||
        ref.producer !== 'pi-scout-research' || ref.registrationId !== id || ref.part !== 'brief' ||
        ref.approval !== false || !(ref.bytes <= MAX_BRIEF_BYTES)) return;
    whole ??= {bytes:ref.bytes, sourceHash:ref.sourceHash};
    const end = offset + Buffer.byteLength(r.excerpt), done = end === whole.bytes;
    if (ref.bytes !== whole.bytes || ref.sourceHash !== whole.sourceHash || end > whole.bytes ||
        r.nextOffset !== (done ? null : end) || r.truncated !== !done || r.complete !== (done && !offset)) return;
    text += r.excerpt;
    offset = r.nextOffset;
  } while (offset !== null);
  if (whole.sourceHash !== digest(text)) return;
  const {assertCurrent} = row;
  return bounded(async () => {
    const body = JSON.parse(text);
    if (body?.version !== 1 || body.question !== args.question || body.scope !== args.scope ||
        !Array.isArray(body.gaps) || !Array.isArray(body.findings) ||
        !body.findings.every(f=>Array.isArray(f?.citations)) ||
        !args.sourceUrls.every(url => body.findings.some(f=>f.citations.some(c=>c?.locator===url && passage(c))))) return;
    const check = (begin = false) => bounded(async () => {
      if (!current() || !await selected()) return false;
      await assertCurrent();
      if (JSON.stringify(await destinationIdentity(ctx)) !== JSON.stringify(destination) || !current()) return false;
      return !begin || await selected(true) && current();
    });
    if (await check()) return {body, destination, check};
  });
}

// Resolve each reference through Scout. No copied source text, cross-session lookup or new index.
export async function checkedBrief(root, reference, ctx, current) {
  try {
    if (!root || !current()) return;
    const destination = await destinationIdentity(ctx);
    if (!destination || !current()) return;
    const read = await readBriefReference(root, reference, {
      maxBytes: MAX_BRIEF_BYTES,
      authorize: async ref => current() && await branchAuthorization(ctx, ref, destination) && current(),
    });
    if (read.ok && read.complete && current()) return { reference: read.reference, destination, body: JSON.parse(read.excerpt) };
  } catch { /* An unresolved pointer supplies no authority or evidence. */ }
}

// The first grant can disappear while reading the second file. Inspect both on the same branch now.
export function currentPair(ctx, before, after) {
  try {
    const target = JSON.stringify(before.destination);
    if (target !== JSON.stringify(after.destination)) return false;
    const entries = branchReferences(ctx.sessionManager.getBranch());
    return (before.check ? [after] : [before, after]).every(value => entries.some(e => referenceKey(e.reference) === referenceKey(value.reference)
      && JSON.stringify(e.destination) === target));
  } catch { return false; }
}

// Persist the boundary before recording a status, indexing the brief or reusing its citations.
export function preserveComparison(result, needsReview) {
  if (!needsReview(result.brief)) return result;
  const { brief } = result;
  const gap = 'Check the earlier comparison for unreviewed pages, gaps and dissent.';
  const gaps = brief.gaps.includes(gap) ? brief.gaps : [...brief.gaps, gap];
  return { ...result, status: 'incomplete', brief: { ...brief, gaps } };
}

// Source IDs and timestamps are local to a fetch. A single snapshot may contain
// several distinct claims, including exceptions to the general rule.
function passage(c) {
  if (typeof c.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(c.sha256)
      || !Number.isSafeInteger(c.start) || c.start < 1 || !Number.isSafeInteger(c.end) || c.end < c.start
      || typeof c.quote !== 'string' || !c.quote.trim()) return;
  return JSON.stringify([c.sha256, c.start, c.end, c.quote]);
}

// Describe the earlier finding numbers, never the contents. A changed passage does not prove a changed fact.
export function compareSources(args, before, after) {
  if (![before, after].every(b => b?.question === args.question && b?.scope === args.scope &&
      Array.isArray(b.findings))) return;
  const targets = new Set(args.sourceUrls), seen = new Map();
  const summary = { changed: [], unchanged: [], unavailable: [], outside: [], semanticApproval: false };
  for (const f of after.findings) {
    if (!Array.isArray(f?.citations)) return;
    for (const c of f.citations) {
      if (!targets.has(c?.locator) || f.status !== 'supported') continue;
      const key = passage(c);
      if (!key) continue;
      if (!seen.has(c.locator)) seen.set(c.locator, new Set());
      seen.get(c.locator).add(key);
    }
  }
  for (const [index, f] of before.findings.entries()) {
    if (!Array.isArray(f?.citations)) return;
    const refs = f.citations.filter(c => targets.has(c?.locator));
    const state = !refs.length ? 'outside'
      : refs.some(c => !seen.has(c.locator) || !passage(c)) ? 'unavailable'
      : refs.some(c => !seen.get(c.locator).has(passage(c))) ? 'changed'
      : refs.length !== f.citations.length ? 'outside' : 'unchanged';
    summary[state].push(index + 1);
  }
  return summary;
}
