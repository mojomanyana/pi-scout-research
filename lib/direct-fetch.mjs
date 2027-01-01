/**
 * Opt-in host-side direct HTTPS fetch for explicitly user-supplied official docs URLs
 * when Docker is unavailable (`scout.directUrls: true` in ecosystem.json or PI_SCOUT_DIRECT_URLS=1).
 *
 * Strict security controls:
 * - Only explicitly supplied HTTPS URLs (never open-ended web search/crawling).
 * - DNS pre-check blocks loopback, RFC1918 private, link-local, multicast, and IPv6 ULA/loopback ranges.
 * - No cookies, no credentials, redirect: 'error' (prevents redirect-to-private-IP SSRF), 15s timeout.
 * - A page is read up to 16 MiB. A longer or endless one is cancelled there and marked as cut.
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { publicUrl } from './public-url.mjs';
import { selectPassagesInSteps } from './supplied-passages.mjs';

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const AT_ONCE = 6;
const TIMEOUT_MS = 15_000;

export function isPrivateOrReservedIp(ip) {
  const version = isIP(ip);
  if (version === 4) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  if (version === 6) {
    const lower = ip.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    if (lower.startsWith('::ffff:')) return isPrivateOrReservedIp(lower.slice(7));
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // ULA
    if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return true; // link-local
    if (lower.startsWith('ff')) return true; // multicast
    return false;
  }
  return true;
}

export async function assertSafePublicUrl(rawUrl, dnsLookup = lookup) {
  const normalized = publicUrl(rawUrl);
  const parsed = new URL(normalized);
  if (parsed.protocol !== 'https:') throw new Error('Direct fetch allows HTTPS URLs only');
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`Direct fetch refused private host: ${host}`);
  }
  if (isIP(host)) {
    if (isPrivateOrReservedIp(host)) throw new Error(`Direct fetch refused private IP: ${host}`);
    return normalized;
  }
  const records = await dnsLookup(host, { all: true });
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`Direct fetch could not resolve host: ${host}`);
  }
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new Error(`Direct fetch refused private resolved IP for ${host}`);
    }
  }
  return normalized;
}

// Formatting is not a line break. Keep block boundaries and literal code lines.
// Excerpts are still checked against this displayed text, never the raw markup.
export function stripHtmlToText(raw) {
  let pre = false;
  return String(raw)
    .replace(/<!--[\s\S]*?(?:-->|$)|<(script|style|template)\b(?:[^<>"']|"[^"]*"|'[^']*')*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/<\/?[a-z!](?:[^<>"']|"[^"]*"|'[^']*')*>|[ \t\r\n]+/gi, (token, i, html) => {
      if (token[0] !== '<') {
        if (pre) return token;
        return /[.!?]/.test(html[i - 1]) && /\p{Lu}/u.test(html[i + token.length]) ? '\n' : ' ';
      }
      if (/^<\/?pre\b/i.test(token)) pre = token[1] !== '/';
      return /^<\/?(?:a|abbr|b|cite|code|em|i|kbd|mark|samp|small|span|strong|sub|sup|time|var|wbr)(?:\s|\/?>)/i.test(token) ? '' : '\n';
    })
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/(?<![ \t])[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Returns for each URL its `count` best passages and the length of the page, or an error. */
export async function fetchPublicOfficialPages({ question, scope, sourceUrls, signal, count = 4, fetchImpl = fetch, dnsLookup = lookup }) {
  const urls = [...sourceUrls], results = new Array(urls.length);
  let next = 0;
  const read = async (rawUrl) => {
    try {
      const safeUrl = await assertSafePublicUrl(rawUrl, dnsLookup);
      const deadline = AbortSignal.timeout(TIMEOUT_MS);
      const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const get = (url) => fetchImpl(url, {
        method: 'GET',
        redirect: 'error',
        credentials: 'omit',
        headers: { accept: 'text/plain, text/markdown, text/html;q=0.9', 'user-agent': 'pi-scout-research/1.0' },
        signal: combined,
      });
      let res = await get(safeUrl);
      // One repeat for a transient gateway failure on this read-only GET.
      // Reuse the original deadline and never retry quota, denial, or cancellation.
      if ([502, 504].includes(res.status) && !combined.aborted) {
        await res.body?.cancel();
        combined.throwIfAborted();
        const checkedAgain = await assertSafePublicUrl(rawUrl, dnsLookup);
        combined.throwIfAborted();
        res = await get(checkedAgain);
      }
      if (!res.ok) {
        await res.body?.cancel();
        return { url: safeUrl, error: `HTTP ${res.status}` };
      }
      // Count decoded bytes. Leaving the loop cancels the stream even without Content-Length.
      const parts = [];
      let bytes = 0;
      for await (const part of res.body ?? []) {
        parts.push(part.subarray(0, MAX_BODY_BYTES - bytes));
        bytes += part.byteLength;
        if (bytes > MAX_BODY_BYTES) break;
      }
      const cut = bytes > MAX_BODY_BYTES;
      // Of a cut page the decoder keeps back a character that the limit has split.
      const rawText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(Buffer.concat(parts), { stream: cut });
      const ctype = (res.headers?.get?.('content-type') ?? '').toLowerCase();
      const text = ctype.includes('html') || /^\s*</.test(rawText) ? stripHtmlToText(rawText) : rawText;
      const passages = await selectPassagesInSteps(text, `${question} ${scope}`, count, signal);
      return { url: safeUrl, passages, characters: text.length, ...(cut ? { cut: true } : {}) };
    } catch (err) {
      return { url: rawUrl, error: err instanceof Error ? err.message : String(err) };
    }
  };
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, urls.length) }, async () => {
    while (next < urls.length) {
      const index = next++;
      results[index] = await read(urls[index]);
    }
  }));
  return results;
}
