import { branchAuthorization, readBriefReference, referenceKey, MAX_BRIEF_BYTES } from '../lib/brief-reference.mjs';
import { validateBrief } from '../lib/brief.mjs';
import { briefValidation } from '../lib/brief-validation.mjs';

const keyFor = c => JSON.stringify([c.sourceId, c.start, c.end, c.quote]);
const partial = 'Some citations come from partial Scout research. Check the original references for unresolved questions.';
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);

// A worker's local IDs are not a grant to read its source catalog. Import only the
// exact checked citation from the immutable brief. Never resolve arbitrary lines.
export async function consolidate({ input, catalog, root, ctx, destination, current }) {
  const validate = (args, source) => validateBrief(args, source, { exactFields: true });
  let initial;
  try { return { brief: validate(input, catalog), evidence: [] }; }
  catch (error) { initial = error; }
  if (!destination || !current() || !Array.isArray(input?.findings)) throw initial;
  const wanted = new Map();
  for (const f of input.findings) for (const c of Array.isArray(f?.citations) ? f.citations : []) {
    // One wrong citation does not spoil the others. The check at the end names it, and only it.
    if (typeof c?.sourceId !== 'string' || typeof c.quote !== 'string' || c.quote.length > 1000 ||
        c.sourceId.length > 64 || !Number.isSafeInteger(c.start) || !Number.isSafeInteger(c.end)) continue;
    if (!catalog.has(c.sourceId)) wanted.set(keyFor(c), c);
  }
  if (!wanted.size) throw initial;
  const workers = () => ctx.sessionManager.getBranch().filter(e =>
    e.type === 'custom' && e.customType === 'scout-worker-brief-v2' && same(e.data?.destination, destination));
  const found = new Map();
  const used = new Map();
  const known = new Set(); // sources that these briefs cite
  const authorize = async ref => current() && await branchAuthorization(ctx, ref, destination) &&
    current() && workers().some(e => same(e.data.reference, ref));
  for (const entry of workers().reverse()) {
    const result = await readBriefReference(root, entry.data.reference, { maxBytes: MAX_BRIEF_BYTES, authorize });
    if (!result.ok || !result.complete) continue;
    let original;
    try { original = JSON.parse(result.excerpt); } catch { continue; }
    if (!Array.isArray(original?.findings) || !Array.isArray(original.gaps)) continue;
    const incomplete = entry.data.researchStatus !== 'complete' || entry.data.researchIssue ||
      original.gaps.length || original.findings.some(f => f?.status === 'unverified');
    for (const f of original.findings) {
      if (!['supported','conflicting'].includes(f?.status) || !Array.isArray(f.citations)) continue;
      for (const c of f.citations) {
        if (!c || typeof c.quote !== 'string' || typeof c.locator !== 'string' || !c.locator ||
            !/^[a-f0-9]{64}$/.test(c.sha256) || typeof c.retrievedAt !== 'string' ||
            !Number.isFinite(Date.parse(c.retrievedAt)) || c.start < 1 || c.end < c.start ||
            !c.quote?.trim() || c.quote.trim().split(/\s+/).length > 25) continue;
        const { sourceId, start, end, locator, retrievedAt, sha256 } = c;
        known.add(sourceId);
        for (const [key, requested] of wanted) {
          if (requested.sourceId !== sourceId || requested.start !== start || requested.end !== end ||
              !requested.quote.trim() || !c.quote.includes(requested.quote)) continue;
          const previous = found.get(key);
          if (previous && (previous.locator !== locator || previous.sha256 !== sha256)) throw initial;
          if (previous) continue;
          found.set(key, { sourceId, start, end, quote: requested.quote, locator, retrievedAt, sha256 });
          used.set(referenceKey(result.reference), { reference: result.reference, status: incomplete ? 'incomplete' : 'complete' });
        }
      }
    }
  }
  const evidence = [...used.values()];
  const source = { citation: c => {
    const imported = c && found.get(keyFor(c));
    if (!imported && known.has(c?.sourceId) && !catalog.has(c.sourceId)) throw briefValidation('WORKER_CITATION', 'quote');
    return imported ?? catalog.citation(c);
  } };
  let brief = validate(input, source);
  if (evidence.some(e => e.status === 'incomplete') && !brief.gaps.includes(partial))
    brief = validate({ ...input, gaps: [...input.gaps, partial] }, source);
  for (const item of evidence) if (!await authorize(item.reference)) throw initial;
  return { brief, evidence };
}
