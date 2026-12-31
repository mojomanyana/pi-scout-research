// Only these locally authored corrections may cross the research tool boundary.
// Never copy a submitted value, source passage or caught exception into a correction.
const messages = Object.freeze({
  BRIEF_OBJECT: 'Provide a research brief object with the required fields.',
  FIELD_UNKNOWN: 'Remove fields that are not part of the research brief schema.',
  REQUEST_MISMATCH: 'Copy the question and scope exactly from the research request.',
  TEXT: 'Use nonempty text.',
  TEXT_1000: 'Use nonempty text of at most 1000 characters.',
  LIST: 'Provide an array of text entries.',
  FINDINGS: 'Provide an array of findings.',
  FINDING_OBJECT: 'Provide a finding object with claim, status, reason and citations.',
  FINDING_STATUS: 'Use supported, conflicting or unverified as the finding status.',
  CITATIONS: 'Provide an array of citations for this finding.',
  CITATION_REQUIRED: 'Supported or conflicting findings require an exact source citation. Otherwise mark the finding unverified and explain the gap.',
  CITATION_OBJECT: 'Provide a citation object with sourceId, start, end and quote.',
  EXCERPT_UNKNOWN: 'Copy a displayed excerpt ID from this research request, without other citation fields.',
  SOURCE_UNKNOWN: 'Choose an existing sourceId from research_sources before citing or reading it.',
  WORKER_CITATION: 'This source belongs to an earlier Scout brief. Copy sourceId, start, end and quote exactly from that brief; a part of the quote is enough.',
  DISCOVERY_ONLY: 'Search snippets are discovery leads. Fetch and cite the original page, or mark the finding unverified and record the gap.',
  LINE_RANGE: 'Use positive whole numbers for start and end, with end at least start.',
  LINE_START: 'The start line is beyond the source. Check its line count with research_sources.',
  PASSAGE_OFFSET: 'Use the nextOffset from the previous research_read result with the same source and line range.',
  QUOTE_WORDS: 'Use an exact excerpt of at most 25 words from the stated lines.',
  QUOTE_REPEATED: 'This quote stands in the source more than once. Add its lines with start and end.',
  QUOTE_NOT_EXACT: 'The quote is not an exact excerpt of the stated lines. Read the passage and copy the text exactly.',
  BRIEF_BYTES: 'The brief is too big. Shorten the longest texts; keep the findings, exact citations and gaps.',
});
const corrections = new WeakMap();
const simpleFields = new Set(['brief', 'question', 'scope', 'doneWhen', 'sourceId', 'lines', 'offset', 'quote', 'questions', 'gaps', 'findings']);
const listField = /^(?:questions|gaps)\[\d{1,6}\]$/;
const findingField = /^findings\[\d{1,6}\](?:\.(?:claim|status|reason|citations(?:\[\d{1,6}\](?:\.(?:sourceId|lines|quote))?)?))?$/;

/**
 * @param {string} code
 * @param {string} [field]
 * @param {{bytes?: number, limit?: number, words?: number, others?: Error[]}} [options] Sizes to name, and further mistakes of the same draft.
 */
export function briefValidation(code, field = 'brief', { bytes, limit, words, others = [] } = {}) {
  const safeCode = Object.hasOwn(messages, code) ? code : 'BRIEF_OBJECT';
  const safeField = typeof field === 'string' && (simpleFields.has(field) || listField.test(field) || findingField.test(field)) ? field : 'brief';
  const size = Number.isSafeInteger(bytes) && Number.isSafeInteger(limit) ? ` It has ${bytes} bytes; at most ${limit} are possible.` : Number.isSafeInteger(words) ? ` It has ${words} words.` : '';
  const more = others.map(briefCorrection).filter(Boolean);
  const correction = Object.freeze({ code: safeCode, field: safeField, message: messages[safeCode] + size, ...(Number.isSafeInteger(words) ? { words } : {}), ...(more.length ? { others: Object.freeze(more) } : {}) });
  const error = new Error(correctionText(correction));
  error.name = 'BriefValidationError';
  corrections.set(error, correction);
  return error;
}

export function briefCorrection(error) {
  return error !== null && typeof error === 'object' ? corrections.get(error) : undefined;
}

// Name every field once and repeat no advice: the model repairs the whole draft in one go.
export function correctionText(correction) {
  const fields = new Map();
  for (const { field, message } of [correction, ...(correction.others ?? [])]) {
    const names = fields.get(message) ?? [];
    fields.set(message, names);
    // Neighbouring entries become one range: citations[0-7].
    const [, before, index, after] = /^(.*\[)(\d+)(\][^[]*)$/.exec(field) ?? [undefined, field];
    const last = names.at(-1);
    if (index && last?.before === before && last.after === after && last.to + 1 === Number(index)) last.to++;
    else names.push({ before, after, from: Number(index), to: Number(index) });
  }
  return [...fields].map(([message, names]) => `${names.map(({ before, after, from, to }) =>
    after === undefined ? before : `${before}${from === to ? from : `${from}-${to}`}${after}`).join(', ')}: ${message}`).join(' ');
}
