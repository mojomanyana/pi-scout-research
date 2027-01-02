import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { briefValidation } from './brief-validation.mjs';

// Far above real work: only a fault or a hostile page meets these.
export const MAX_SOURCES = 640;
export const MAX_SOURCE_TEXT = 8 * 1024 * 1024;
const MAX_CATALOG_BYTES = 64 * 1024 * 1024;
// One read by a model. Every further read is a paid request, so a page is not small.
const pageSize = 24000;

/** Some characters, an emoji for example, are two units long. Is this place in the middle of one? */
export function splitsSurrogatePair(text, offset) {
  return offset > 0 && offset < text.length &&
    /[\uD800-\uDBFF]/u.test(text[offset - 1]) && /[\uDC00-\uDFFF]/u.test(text[offset]);
}

export const digest = value => createHash('sha256').update(value).digest('hex');

export function boundedText(value, name, limit) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) {
    throw new Error(`${name} must be nonempty text of at most ${limit} characters`);
  }
  return value;
}

const breaks = text => text.match(/\n/g)?.length ?? 0;

export class Catalog {
  #sources;
  #lines = new Map();
  constructor(document) {
    if (document?.version !== 1 || !Array.isArray(document.sources) || document.sources.length > MAX_SOURCES) {
      throw new Error(`Expected version 1 catalog with at most ${MAX_SOURCES} sources`);
    }
    this.#sources = new Map();
    for (const source of document.sources) {
      if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(source.id) || this.#sources.has(source.id)) {
        throw new Error('Source IDs must be unique lowercase identifiers');
      }
      const text = boundedText(source.text, 'source text', MAX_SOURCE_TEXT);
      if (digest(text) !== source.sha256) throw new Error(`Source hash mismatch: ${source.id}`);
      if (!/^\d{4}-\d{2}-\d{2}T/.test(source.retrievedAt) || !Number.isFinite(Date.parse(source.retrievedAt))) {
        throw new Error(`Invalid retrieval date: ${source.id}`);
      }
      this.#sources.set(source.id, Object.freeze({
        id: source.id, title: boundedText(source.title, 'title', 16000),
        locator: boundedText(source.locator, 'locator', 16000),
        retrievedAt: source.retrievedAt, sha256: source.sha256, text,
      }));
    }
  }
  static async open(path) {
    const { size } = await stat(path);
    if (size > MAX_CATALOG_BYTES) throw new Error(`The catalog has ${size} bytes; at most ${MAX_CATALOG_BYTES} are possible. Split it.`);
    return new Catalog(JSON.parse(await readFile(path, 'utf8')));
  }
  list() {
    return [...this.#sources.values()].map(({ text, ...metadata }) => ({
      ...metadata, lines: this.#split(metadata.id).length,
    }));
  }
  has(id) { return this.#sources.has(id); }
  with(source) {
    const existing = this.#sources.get(source.id);
    if (existing && existing.sha256 !== source.sha256) throw new Error('A source ID cannot silently change content');
    // Only the new text is checked and hashed. The others passed when they came in.
    const next = new Catalog({ version: 1, sources: [source] });
    next.#sources = new Map([...[...this.#sources].filter(([id]) => id !== source.id), ...next.#sources]);
    if (next.#sources.size > MAX_SOURCES) throw new Error(`A catalog holds at most ${MAX_SOURCES} sources`);
    next.#lines = new Map([...this.#lines].filter(([id]) => id !== source.id));
    return next;
  }
  #split(id) {
    let lines = this.#lines.get(id);
    if (!lines) this.#lines.set(id, lines = this.#sources.get(id).text.split('\n'));
    return lines;
  }
  #whole(id) {
    const source = this.#sources.get(id);
    if (!source) throw briefValidation('SOURCE_UNKNOWN', 'sourceId');
    const { text, ...metadata } = source;
    return { ...metadata, start: 1, passage: text };
  }
  #range(id, start, end) {
    const { passage: text, ...metadata } = this.#whole(id);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
      throw briefValidation('LINE_RANGE', 'lines');
    }
    const lines = this.#split(id);
    if (start > lines.length) throw briefValidation('LINE_START', 'lines');
    const passage = lines.slice(start - 1, end).join('\n');
    return { ...metadata, start, end: Math.min(end, lines.length), passage, trusted: false };
  }
  read(id, start = 1, end = start + 39, offset = 0, size = pageSize) {
    const range = this.#range(id, start, end);
    const { passage } = range;
    if (!Number.isSafeInteger(offset) || offset < 0 || (offset > 0 && offset >= passage.length) ||
        splitsSurrogatePair(passage, offset)) {
      throw briefValidation('PASSAGE_OFFSET', 'offset');
    }
    if (offset === 0 && passage.length <= size) return range;
    let stop = Math.min(offset + size, passage.length);
    if (splitsSurrogatePair(passage, stop)) stop--;
    return { ...range, passage: passage.slice(offset, stop), offset,
      ...(stop < passage.length ? { nextOffset: stop, charactersLeft: passage.length - stop } : {}) };
  }
  citation(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw briefValidation('CITATION_OBJECT');
    if (Object.hasOwn(input, 'excerptId')) throw briefValidation('EXCERPT_UNKNOWN');
    const { sourceId, start, end, quote } = input;
    // A quote that stands in its source only once needs no lines.
    const anywhere = start === undefined && end === undefined;
    if (!anywhere && (!Number.isSafeInteger(start) || !Number.isSafeInteger(end))) throw briefValidation('LINE_RANGE', 'lines');
    const passage = anywhere ? this.#whole(sourceId) : this.#range(sourceId, start, end);
    if (typeof quote !== 'string' || !quote.trim() || quote.length > 1000) throw briefValidation('TEXT_1000', 'quote');
    const words = quote.trim().split(/\s+/u).length;
    if (words > 25) throw briefValidation('QUOTE_WORDS', 'quote', { words });
    // A model can render a Windows newline as LF. Store the exact source substring.
    let sourceQuote = quote;
    if (!passage.passage.includes(quote)) {
      if (!quote.includes('\n')) throw briefValidation('QUOTE_NOT_EXACT', 'quote');
      const pattern = quote.split(/\r?\n/).map(RegExp.escape).join('\\r?\\n');
      sourceQuote = new RegExp(pattern, 'u').exec(passage.passage)?.[0];
      if (!sourceQuote) throw briefValidation('QUOTE_NOT_EXACT', 'quote');
      if (sourceQuote.length > 1000) throw briefValidation('TEXT_1000', 'quote');
    }
    if (anywhere && passage.passage.indexOf(sourceQuote) !== passage.passage.lastIndexOf(sourceQuote)) throw briefValidation('QUOTE_REPEATED', 'lines');
    // A wide range says little about the place. Keep the lines of the quote itself.
    let lines = { start, end: passage.end };
    if (anywhere || passage.end - start >= 80) {
      const first = passage.start + breaks(passage.passage.slice(0, passage.passage.indexOf(sourceQuote)));
      lines = { start: first, end: first + breaks(sourceQuote) };
    }
    return {
      sourceId, ...lines, quote: sourceQuote, locator: passage.locator,
      sha256: passage.sha256, retrievedAt: passage.retrievedAt,
    };
  }
}
