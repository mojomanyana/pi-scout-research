import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Catalog, digest, MAX_SOURCES } from '../lib/catalog.mjs';
import { briefCorrection } from '../lib/brief-validation.mjs';
import { createResearch } from '../worker/research.mjs';

function source(text) {
  return { id: 'schema', title: 'Release schema', locator: 'local:schema.json',
    retrievedAt: '2026-11-25T00:00:00Z', text, sha256: digest(text) };
}

test('the worker pages through one physical line without splitting a Unicode character', async () => {
  const text = 'a'.repeat(23999) + '\u{1F4DA}' + 'b'.repeat(25000) + '"retryLimit":4';
  const snapshot = source(text);
  const research = createResearch({ question: 'What is the retry limit?', scope: 'Release schema',
    sources: [snapshot], mode: 'offline' }, '.', {});
  const tool = research.tools.find(tool => tool.name === 'research_read');
  const args = { sourceId: snapshot.id, start: 1, end: 1 };
  const read = async extra => (await tool.execute('test', { ...args, ...extra })).details;
  const first = await read({});
  assert.ok(tool.parameters.properties.offset);
  assert.ok(!tool.parameters.required.includes('offset'));
  assert.equal(first.nextOffset, 23999);
  assert.equal(first.charactersLeft, text.length - 23999);
  const second = await read({ offset: first.nextOffset });
  const third = await read({ offset: second.nextOffset });
  assert.equal(third.nextOffset, undefined);
  assert.equal(third.charactersLeft, undefined);
  assert.equal(first.passage + second.passage + third.passage, text);
  for (const page of [first, second, third]) {
    assert.ok(page.passage.length <= 24000 && page.passage.isWellFormed());
    assert.equal(page.sha256, snapshot.sha256);
    assert.deepEqual([page.start, page.end], [1, 1]);
  }
  const catalog = new Catalog({ version: 1, sources: [snapshot] });
  assert.equal(catalog.citation({ ...args, quote: '"retryLimit":4' }).quote, '"retryLimit":4');
  assert.throws(() => catalog.citation({ ...args, quote: '"retryLimit":5' }), /exact excerpt/);
  for (const offset of [-1, 24000, text.length, 1.5]) {
    assert.throws(() => catalog.read('schema', 1, 1, offset), e => briefCorrection(e)?.code === 'PASSAGE_OFFSET');
  }
});

test('multiline citations retain exact source line endings and match punctuation literally', () => {
  const snapshot = source('first (rate: 4).\r\nsecond [value] $9\nlast');
  const catalog = new Catalog({ version: 1, sources: [snapshot] });
  const cite = quote => catalog.citation({ sourceId: 'schema', start: 1, end: 2, quote });
  const original = 'first (rate: 4).\r\nsecond [value] $9';
  assert.equal(cite(original).quote, original);
  assert.equal(cite(original.replace('\r\n', '\n')).quote, original);
  assert.throws(() => cite('first (rate: 5).\nsecond [value] $9'), /exact excerpt/);
  assert.throws(() => cite('second [value] $9\nlast'), /exact excerpt/);
  assert.equal(catalog.read('schema', 3, 3).nextOffset, undefined);
});

test('a long manual is read in few parts, over any number of lines, and a large catalog stays quick', () => {
  const text = Array.from({ length: 20000 }, (_, index) => `Rule ${index + 1}: keep the label visible.`).join('\n');
  const catalog = new Catalog({ version: 1, sources: [source(text)] });
  let offset = 0, read = '', reads = 0;
  do {
    const page = catalog.read('schema', 1, 20000, offset);
    assert.deepEqual([page.start, page.end], [1, 20000]);
    read += page.passage; offset = page.nextOffset; reads++;
  } while (offset !== undefined);
  assert.equal(read, text);
  assert.ok(text.length > 5 * 131072 && reads <= Math.ceil(text.length / 24000));
  let many = catalog;
  for (let index = 0; index < 300; index++) many = many.with({ ...source(`Page ${index}`), id: `page-${index}` });
  assert.equal(many.list().length, 301);
  assert.equal(many.list().find(row => row.id === 'schema').lines, 20000);
  assert.equal(many.read('page-299', 1, 1).passage, 'Page 299');
  assert.throws(() => many.with({ ...source('Other text'), id: 'page-7' }), /cannot silently change/);
  assert.throws(() => new Catalog({ version: 1, sources: Array.from({ length: MAX_SOURCES + 1 }, (_, index) => ({ ...source('x'), id: `s-${index}` })) }), /at most 640 sources/);
});

test('the catalog script takes long local files, and says which file is too big', async t => {
  const root = await mkdtemp(join(tmpdir(), 'scout-catalog-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const long = Array.from({ length: 30000 }, (_, i) => `Line ${i + 1} of a long local handbook, with some more words.`).join('\n');
  assert.ok(Buffer.byteLength(long) > 10 * 131072);
  await writeFile(join(root, 'handbook.txt'), long);
  await writeFile(join(root, 'huge.txt'), Buffer.alloc(9 * 1024 * 1024, 'x'));
  const run = async entries => {
    await writeFile(join(root, 'manifest.json'), JSON.stringify(entries));
    return spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/prepare-catalog.mjs', import.meta.url)),
      join(root, 'manifest.json'), join(root, 'catalog.json')], { encoding: 'utf8' });
  };
  const refused = await run([{ id: 'huge', title: 'Huge', path: 'huge.txt' }]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /huge\.txt has 9437184 bytes; at most 8388608 are possible\. Split it\./);
  const many = Array.from({ length: 100 }, (_, i) => ({ id: `handbook-${i}`, title: 'Handbook', path: 'handbook.txt' })).slice(0, 12);
  const saved = await run(many);
  assert.equal(saved.status, 0, saved.stderr);
  const catalog = await Catalog.open(join(root, 'catalog.json'));
  assert.equal(catalog.list().length, 12);
  assert.match(catalog.read('handbook-3', 30000, 30000).passage, /^Line 30000 /);
});
