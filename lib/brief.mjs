import { mkdir, open, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { boundedText, digest } from './catalog.mjs';
import { MAX_BRIEF_BYTES, briefReference, readBriefReference } from './brief-reference.mjs';
import { briefValidation, briefCorrection } from './brief-validation.mjs';

const BRIEF_FIELDS = ['question', 'scope', 'questions', 'doneWhen', 'findings', 'gaps'];
const FINDING_FIELDS = ['claim', 'status', 'reason', 'citations'];
const CITATION_FIELDS = ['sourceId', 'start', 'end', 'quote'];

// The model-facing research_brief schema is deliberately compact; this function is the authority for
// every rule. `exactFields` also refuses fields outside the submitted brief shape.
/**
 * @typedef {{claim: string, status: 'supported' | 'conflicting' | 'unverified', reason: string,
 *   citations: Array<{sourceId: string, start: number, end: number, quote: string, locator: string}>}} Finding
 * @returns {{version: 1, question: string, scope: string, questions: string[], doneWhen: string,
 *   findings: Finding[], gaps: string[]}}
 */
export function validateBrief(input, catalog, { exactFields = false, targets = [] } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw briefValidation('BRIEF_OBJECT');
  // Collect every mistake. A model that hears of one at a time writes the whole brief again for each.
  const mistakes = [];
  const wrong = (code, field, size) => { mistakes.push(briefValidation(code, field, size)); };
  const onlyFields = (value, allowed, field) => {
    if (exactFields && Object.keys(value).some(key => !allowed.includes(key))) wrong('FIELD_UNKNOWN', field);
  };
  const text = (value, field) => {
    if (typeof value !== 'string' || !value.trim()) wrong('TEXT', field);
    return value;
  };
  const strings = (value, name) => {
    if (!Array.isArray(value)) { wrong('LIST', name); return []; }
    return value.map((item, index) => text(item, `${name}[${index}]`));
  };
  const cite = (citation, status, field) => {
    if (citation && typeof citation === 'object' && !Array.isArray(citation)) onlyFields(citation, CITATION_FIELDS, field);
    try {
      const checked = catalog.citation(citation);
      if (status !== 'unverified' && /^search:(exa|brave):/.test(checked.locator)) throw briefValidation('DISCOVERY_ONLY', 'sourceId');
      return checked;
    } catch (error) {
      const correction = briefCorrection(error);
      if (!correction) throw error;
      wrong(correction.code, correction.field === 'brief' ? field : `${field}.${correction.field}`, { words: correction.words });
      return undefined;
    }
  };
  onlyFields(input, BRIEF_FIELDS, 'brief');
  if (!Array.isArray(input.findings)) wrong('FINDINGS', 'findings');
  const findings = (Array.isArray(input.findings) ? input.findings : []).map((finding, index) => {
    const field = `findings[${index}]`;
    if (!finding || typeof finding !== 'object' || Array.isArray(finding)) { wrong('FINDING_OBJECT', field); return undefined; }
    onlyFields(finding, FINDING_FIELDS, field);
    if (!['supported', 'conflicting', 'unverified'].includes(finding.status)) wrong('FINDING_STATUS', `${field}.status`);
    if (!Array.isArray(finding.citations)) wrong('CITATIONS', `${field}.citations`);
    else if (finding.status !== 'unverified' && finding.citations.length === 0) wrong('CITATION_REQUIRED', `${field}.citations`);
    return {
      claim: text(finding.claim, `${field}.claim`), status: finding.status, reason: text(finding.reason, `${field}.reason`),
      citations: (Array.isArray(finding.citations) ? finding.citations : [])
        .map((citation, citationIndex) => cite(citation, finding.status, `${field}.citations[${citationIndex}]`)),
    };
  });
  const brief = {
    version: 1, question: text(input.question, 'question'), scope: text(input.scope, 'scope'),
    questions: strings(input.questions, 'questions'), doneWhen: text(input.doneWhen, 'doneWhen'),
    findings, gaps: strings(input.gaps, 'gaps'),
  };
  if (mistakes.length) {
    const { code, field, words } = briefCorrection(mistakes[0]);
    throw briefValidation(code, field, { words, others: mistakes.slice(1) });
  }
  // The host and worker check the same validated locators. Fetching a page alone cannot cover it.
  if (targets.length && !brief.gaps.length && findings.length) {
    const cited = new Set(findings.flatMap(f => f.citations.map(c => c.locator)));
    const missed = targets.flatMap((url, i) => cited.has(url) ? [] : ['Source ' + (i + 1)]);
    if (missed.length) brief.gaps.push(missed.join(', ') + ' returned no cited passage. Check coverage before relying on this answer.');
  }
  checkSize(JSON.stringify(brief) + '\n');
  return brief;
}

function checkSize(text) {
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > MAX_BRIEF_BYTES) throw briefValidation('BRIEF_BYTES', 'brief', { bytes, limit: MAX_BRIEF_BYTES });
  return bytes;
}

// This records coverage gaps, not semantic approval of the cited conclusions.
export function briefOutcome(brief) {
  return !brief.findings.length || brief.gaps.length || brief.findings.some(finding => finding.status !== 'supported')
    ? 'incomplete' : 'complete';
}

export class BriefStore {
  constructor(root) { this.root = root; }
  async save(sessionId, brief) {
    boundedText(sessionId, 'session identity', 200);
    const directory = join(this.root, digest(sessionId));
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const stat = await lstat(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Brief directory must be a real directory');
    const bytes = JSON.stringify(brief) + '\n';
    const length = checkSize(bytes);
    const sha256 = digest(bytes);
    const reference = briefReference(sessionId, sha256, length);
    const path = join(directory, `${sha256}.json`);
    let handle;
    try {
      handle = await open(path, 'wx', 0o600);
      await handle.writeFile(bytes, 'utf8');
      await handle.sync();
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const existing = await readBriefReference(this.root, reference, { maxBytes: MAX_BRIEF_BYTES, authorize: async () => true });
      if (!existing.ok || !existing.complete || existing.excerpt !== bytes) {
        throw new Error('Existing brief does not match its identity');
      }
    } finally { await handle?.close(); }
    return { path, sha256, reference };
  }
}

// Pi's active branch is authoritative, never the newest file in the storage directory.
export function branchBrief(entries) {
  return entries.findLast(entry => entry.type === 'custom' && entry.customType === 'scout-brief-v1')?.data;
}
