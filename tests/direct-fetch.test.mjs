import test from 'node:test';
import assert from 'node:assert/strict';
import { assertSafePublicUrl, fetchPublicOfficialPages, isPrivateOrReservedIp, stripHtmlToText } from '../lib/direct-fetch.mjs';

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

test('an oversized response is cancelled as soon as it crosses the page allowance',async()=>{
 let pieces=0,cancelled=false;
 const payload=new ReadableStream({
   pull(controller){controller.enqueue(new Uint8Array(65536));if(++pieces===80)controller.close();},
   cancel(){cancelled=true;}
 });
 const [page]=await fetchPublicOfficialPages({question:'test',scope:'public',sourceUrls:['https://example.org/'],
   dnsLookup:async()=>[{address:'93.184.216.34'}],fetchImpl:async()=>new Response(payload)});
 assert.match(page.error,/2 MiB/);assert.equal(cancelled,true);assert.ok(pieces<=34);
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
