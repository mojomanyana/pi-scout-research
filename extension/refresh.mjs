import { branchAuthorization, branchReferences, destinationIdentity, referenceKey, MAX_BRIEF_BYTES, readBriefReference } from '../lib/brief-reference.mjs';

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
    return [before, after].every(value => entries.some(e => referenceKey(e.reference) === referenceKey(value.reference)
      && JSON.stringify(e.destination) === target));
  } catch { return false; }
}

// Persist the boundary before recording a status, indexing the brief or reusing its citations.
export function preserveComparison(result, open) {
  if (!open) return result;
  const { brief } = result;
  const gap = 'Check the earlier comparison for unreviewed pages, gaps and dissent.';
  const gaps = brief.gaps.length >= 12 || brief.gaps.includes(gap) ? brief.gaps : [...brief.gaps, gap];
  return { ...result, status: 'incomplete', brief: { ...brief, gaps } };
}

// Describe the earlier finding numbers, never the contents. A changed passage does not prove a changed fact.
export function compareSources(args, before, after) {
  if (![before, after].every(b => b?.question === args.question && b?.scope === args.scope &&
      Array.isArray(b.findings) && b.findings.length <= 20)) return;
  const targets = new Set(args.sourceUrls), seen = new Map();
  const summary = { changed: [], unchanged: [], unavailable: [], outside: [], semanticApproval: false };
  for (const f of after.findings) {
    if (!Array.isArray(f?.citations)) return;
    for (const c of f.citations) {
      if (!targets.has(c?.locator) || !/^[a-f0-9]{64}$/.test(c.sha256)) continue;
      if (!seen.has(c.locator)) seen.set(c.locator, new Set());
      if (f.status === 'supported') seen.get(c.locator).add(c.sha256);
    }
  }
  for (const [index, f] of before.findings.entries()) {
    if (!Array.isArray(f?.citations)) return;
    const refs = f.citations.filter(c => targets.has(c?.locator));
    const state = !refs.length ? 'outside'
      : refs.some(c => !seen.get(c.locator)?.size || !/^[a-f0-9]{64}$/.test(c.sha256)) ? 'unavailable'
      : refs.some(c => !seen.get(c.locator).has(c.sha256)) ? 'changed' : 'unchanged';
    summary[state].push(index + 1);
  }
  return summary;
}
