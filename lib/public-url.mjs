// URL validation does not endorse a publisher or enforce Docker's network egress.
export const MAX_SOURCE_URLS = 100;
const MAX_URL = 16000;
const invalid = (message, size) => Object.assign(new Error(message), { code: 'SOURCE_URLS_INVALID', size });
const checkLength = url => {
  if (url.length > MAX_URL) throw invalid(`A public URL has ${url.length} characters; at most ${MAX_URL} are possible`, { field: 'link', characters: url.length, limit: MAX_URL });
};
export function publicUrl(value) {
  if (typeof value === 'string') checkLength(value);
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || /[\x00-\x20\x7f]/.test(value)) {
    throw invalid(`Use an exact public HTTPS URL of at most ${MAX_URL} characters`);
  }
  let url;
  try { url = new URL(value); }
  catch { throw invalid('Use a valid public HTTPS URL'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw invalid('Use a public HTTPS URL without credentials or a fragment');
  }
  checkLength(url.href);
  return url.href;
}

export function sourceUrls(value, mode) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_SOURCE_URLS) throw invalid(`Provide at most ${MAX_SOURCE_URLS} known public source URLs`,
    { field: 'list of links', entries: value?.length, limit: MAX_SOURCE_URLS });
  if (mode !== 'public' && value.length) throw invalid('Direct public source URLs require public research mode');
  const urls = value.map(publicUrl);
  if (new Set(urls).size !== urls.length) throw invalid('Provide distinct public source URLs');
  return urls;
}

// Providers frequently return a section anchor. Fetching that link retrieves
// the same page bytes, so deduplicate and cite the fragment-free document URL.
function discoveryUrl(value) {
  if (typeof value !== 'string') return;
  try { return publicUrl(value.split('#', 1)[0]); }
  catch { return; }
}

// Titles and snippets only lead to a page. The page itself is read whole.
export const label = (text, limit) => text.length > limit ? `${text.slice(0, limit - 1).toWellFormed()}…` : text;

export function discoveryLeads(rows, snippetField, privateValue) {
  const results = [];
  const seen = new Set();
  for (const row of rows) {
    const url = discoveryUrl(row?.url);
    if (!url || seen.has(url)) continue;
    const title = typeof row.title === 'string' ? row.title : url;
    const snippet = typeof row[snippetField] === 'string' ? row[snippetField] : '';
    // An error-shaped response can reflect an authorization header as a result.
    if (privateValue && [url, title, snippet].some(value => value.includes(privateValue))) continue;
    seen.add(url);
    results.push({ url, title: label(title, 300), snippet: label(snippet, 400) });
    if (results.length === 5) break;
  }
  return results;
}

// Brave takes a short query. A longer question is searched by its first words.
export function discoveryQuery(question) {
  const whole = question.trim(), words = whole.split(/\s+/u);
  if (words.length <= 75 && [...whole].length <= 600) return whole;
  let query = '';
  for (const word of words.slice(0, 75)) {
    const next = query ? `${query} ${word}` : word;
    if ([...next].length > 600) break;
    query = next;
  }
  return query;
}
