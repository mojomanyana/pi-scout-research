import test from 'node:test';
import assert from 'node:assert/strict';
import { assertSafePublicUrl, fetchPublicOfficialPages, isPrivateOrReservedIp, stripHtmlToText } from '../lib/direct-fetch.mjs';
import { shownCharacters } from '../lib/supplied-passages.mjs';
import { heldMegabytes } from './memory-fixture.mjs';

test('isPrivateOrReservedIp blocks loopback, RFC1918, link-local, and IPv6 ULA', () => {
  for (const bad of ['127.0.0.1', '10.0.0.5', '172.16.1.1', '192.168.1.1', '169.254.169.254', '::1', 'fc00::1', 'fe80::1']) {
    assert.equal(isPrivateOrReservedIp(bad), true, bad);
  }
  assert.equal(isPrivateOrReservedIp('93.184.216.34'), false);
  assert.equal(isPrivateOrReservedIp('2606:2800:220:1:248:1893:25c8:1946'), false);
});

test('assertSafePublicUrl blocks localhost, HTTP, and DNS resolving to private IPs', async () => {
  await assert.rejects(() => assertSafePublicUrl('http://example.com/docs'));
  await assert.rejects(() => assertSafePublicUrl('https://localhost/secret'));
  await assert.rejects(() => assertSafePublicUrl('https://rebind.example.com/', async () => [{ address: '127.0.0.1', family: 4 }]));
  const ok = await assertSafePublicUrl('https://nodejs.org/api/sqlite.html', async () => [{ address: '104.20.23.46', family: 4 }]);
  assert.equal(ok, 'https://nodejs.org/api/sqlite.html');
});

test('fetchPublicOfficialPages strips HTML and extracts relevant passages without Docker', async () => {
  const html = '<html><body><script>evil()</script><h1>Node SQLite</h1><p>DatabaseSync supports synchronous FTS5 queries in Node 24.</p></body></html>';
  assert.doesNotMatch(stripHtmlToText(html), /evil/);
  const pages = await fetchPublicOfficialPages({
    question: 'Does Node 24 DatabaseSync support FTS5?',
    scope: 'node:sqlite',
    sourceUrls: ['https://nodejs.org/api/sqlite.html'],
    dnsLookup: async () => [{ address: '104.20.23.46', family: 4 }],
    fetchImpl: async () => new Response(html, { headers: { 'content-type': 'text/html' } }),
  });
  assert.equal(pages.length, 1);
  assert.equal(pages[0].error, undefined);
  assert.ok(pages[0].passages.length >= 1);
  assert.match(pages[0].passages[0].text, /DatabaseSync/);
});

const open = { scope: 'public', dnsLookup: async () => [{ address: '93.184.216.34' }] };

test('an endless page is cancelled at the last limit, and what was read until then is used', async () => {
  let pieces = 0, cancelled = false;
  const piece = new TextEncoder().encode('Records are kept for 37 days.\n'.repeat(2184));
  const payload = new ReadableStream({
    pull(controller) { controller.enqueue(piece); if (++pieces === 1000) controller.close(); },
    cancel() { cancelled = true; },
  });
  const [page] = await fetchPublicOfficialPages({ ...open, question: 'How long are records kept?', sourceUrls: ['https://example.org/'],
    fetchImpl: async () => new Response(payload) });
  assert.equal(page.error, undefined);
  assert.equal(page.cut, true);
  assert.match(page.passages[0].text, /kept for 37 days/);
  assert.equal(cancelled, true);
  assert.ok(pieces * piece.length < 17 * 1024 * 1024, `${pieces} pieces`);
});

test('of a page above the limit exactly the first 16 MiB are used, without half a character at the end', async () => {
  const limit = 16 * 1024 * 1024, line = 'Nothing to see in this line.\n', phrase = 'Zanzibar records are kept for 37 days.';
  const filler = Buffer.from(line.repeat(Math.ceil(limit / line.length)));
  const read = async (...chunks) => {
    const [page] = await fetchPublicOfficialPages({ ...open, question: 'How long are Zanzibar records kept?', sourceUrls: ['https://example.org/'],
      fetchImpl: async () => new Response(ReadableStream.from(chunks)) });
    assert.equal(page.error, undefined);
    return { ...page, text: page.passages.map(part => part.text).join('\n') };
  };
  // The phrase ends with the last byte that counts: nothing is missing and nothing is cut.
  const exact = Buffer.concat([filler.subarray(0, limit - phrase.length), Buffer.from(phrase)]);
  const fits = await read(exact.subarray(0, 1000), exact.subarray(1000));
  assert.deepEqual([fits.characters, fits.cut], [limit, undefined]);
  assert.ok(fits.text.includes(phrase));
  const longer = await read(exact, Buffer.from('!'));
  assert.deepEqual([longer.characters, longer.cut], [limit, true]);
  assert.ok(longer.text.endsWith(phrase));
  // The whole page can come in one piece. What stands behind the limit is not found.
  for (const chunks of [[Buffer.concat([filler.subarray(0, limit), Buffer.from(phrase)])], [filler.subarray(0, limit - 1), Buffer.from('.' + phrase)]]) {
    const behind = await read(...chunks);
    assert.deepEqual([behind.characters, behind.cut], [limit, true]);
    assert.doesNotMatch(behind.text, /Zanzibar/);
  }
  // A character of two, three or four bytes that begins before the limit and ends behind it is left out whole.
  for (const character of ['é', '资', '😀']) for (let inside = 1; inside < Buffer.byteLength(character); inside++) {
    const split = await read(Buffer.concat([filler.subarray(0, limit - inside - phrase.length), Buffer.from(phrase + character)]));
    assert.deepEqual([split.characters, split.cut], [limit - inside, true]);
    assert.ok(split.text.endsWith(phrase), character + inside);
  }
});

test('a page of ten times the old size is read whole, and the parts that fit the question are told from the rest', async () => {
  const filler = '<p>Introduction and navigation of this manual.</p>\n';
  const html = `<html>${filler.repeat(120000)}<p>Archived records are kept for 37 days.</p>${filler.repeat(120000)}</html>`;
  assert.ok(html.length > 5 * 2 * 1024 * 1024);
  const [page] = await fetchPublicOfficialPages({ ...open, question: 'How long are archived records kept?', count: 40, sourceUrls: ['https://example.org/'],
    fetchImpl: async () => new Response(html, { headers: { 'content-type': 'text/html' } }) });
  assert.equal(page.error, undefined);
  assert.equal(page.cut, undefined);
  assert.equal(page.passages.length, 40);
  assert.ok(page.passages.some(part => part.text.includes('Archived records are kept for 37 days.')));
  assert.ok(page.characters > 10000000 && shownCharacters(page.passages) < 70000, String(page.characters));
});

test('all supplied pages are fetched, a few at a time, in the given order', async () => {
  const sourceUrls = Array.from({ length: 40 }, (_, index) => `https://example.org/${index}`);
  let active = 0, peak = 0;
  const pages = await fetchPublicOfficialPages({ ...open, question: 'Which rule?', sourceUrls, fetchImpl: async url => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve)); active--;
    return new Response(`Rule of ${url}`);
  } });
  assert.deepEqual(pages.map(page => page.passages[0].text), sourceUrls.map(url => `Rule of ${url}`));
  assert.ok(peak <= 6);
});

test('of many large pages only the parts that are shown stay in memory', async () => {
  const page = Buffer.from('A plain sentence that fills the page and says nothing about it.\n'.repeat(62500));
  const before = await heldMegabytes();
  const pages = await fetchPublicOfficialPages({ ...open, question: 'Which rule?', count: 1,
    sourceUrls: Array.from({ length: 40 }, (_, index) => `https://example.org/${index}`), fetchImpl: async () => new Response(page) });
  assert.equal(pages.filter(({ passages, characters }) => passages.length === 1 && characters > 3900000).length, 40);
  const left = await heldMegabytes() - before;
  assert.ok(left < 20, `${Math.round(left)} MB for 40 passages`);
});

test('a long question about a large page does not stop Pi: other work runs while the parts are chosen', async t => {
  const question = Array.from({ length: 700 }, (_, index) => `subject${index}`).join(' '), page = 'A plain sentence that fills the page. '.repeat(60000);
  const stop = new AbortController();
  let turns = 0, going = true;
  t.after(() => { going = false; });
  const other = () => { turns++; if (going) setImmediate(other); };
  const read = signal => fetchPublicOfficialPages({ ...open, question, signal, sourceUrls: ['https://example.org/'], fetchImpl: async () => new Response(page) });
  other();
  const [{ passages }] = await read();
  assert.ok(turns > 20, `${turns} turns`);
  assert.equal(passages.length, 4);
  // A cancel is one of the things that must get through.
  const cancelled = read(stop.signal);
  setTimeout(() => stop.abort(), 20);
  assert.match((await cancelled)[0].error, /abort/i);
});

test('a hostile page cannot keep the cleaner busy', () => {
  const started = performance.now();
  for (const piece of ['<script ', '<style "', '<a \'', '<!-- ', '</script ', '<pre ']) stripHtmlToText(piece.repeat(1000000));
  assert.ok(performance.now() - started < 10000, `${Math.round(performance.now() - started)} ms`);
  assert.equal(stripHtmlToText('<p>Yes.</p><script data-note="a > b < c">bad()</script><p>No.</p>'), 'Yes.\n\nNo.');
});

test('formatting does not split the subject or exception from a cited statement', () => {
  const html = '<p>The <a href="/rules" title="Rate > 2"><strong>blue</strong></a> switch is off\n' +
    'in <code>Quiet</code> mode. Press <kbd>F2</kbd> to edit.</p>' +
    '<ul><li>Keep <em>drafts</em>.</li><li>Skip uploads.</li></ul>' +
    '<pre><code>a  = 1\nb  = 2</code></pre><p>See<br>below.</p>';
  assert.deepEqual(stripHtmlToText(html).split(/\n+/), [
    'The blue switch is off in Quiet mode.', 'Press F2 to edit.', 'Keep drafts.', 'Skip uploads.',
    'a  = 1', 'b  = 2', 'See', 'below.',
  ]);
});

test('hidden markup cannot become a standalone quote', () => {
  const html = '<p>Do <!--comment-->not <i>send</i>.</p><script>bad()</script><style>bad()</style>' +
    '<template>unpublished</template><div>Tags &lt;i&gt; stay literal.</div>';
  assert.deepEqual(stripHtmlToText(html).split(/\n+/), ['Do not send.', 'Tags <i> stay literal.']);
});

test('only transient gateway failures receive one retry on the original deadline', async () => {
  for (const status of [502, 504, 403, 429]) {
    let calls = 0;
    let firstSignal;
    const [page] = await fetchPublicOfficialPages({
      question: 'Example', scope: 'Documentation',
      sourceUrls: ['https://example.org/guide'],
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async (_url, { signal }) => {
        if (++calls === 1) firstSignal = signal;
        else assert.equal(firstSignal, signal);
        return new Response('Unavailable', { status });
      },
    });
    assert.equal(calls, [502, 504].includes(status) ? 2 : 1);
    assert.equal(page.error, 'HTTP ' + status);
  }
});
