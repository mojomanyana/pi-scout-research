// What the conversation gets from a finished worker. Whatever is too long for it lies whole beside the brief.
import { randomUUID } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { digest } from '../lib/catalog.mjs';

const SHOWN_ANSWER = 65536;
const SHOWN_PARTIAL = 16000;
const SHOWN_ENTRY = 4000;
// One session entry carries the text of this many characters of pages. Pi copies its entries often.
const SESSION_PAGES = 1024 * 1024;

const entry = (head, text) => head + (text.length > SHOWN_ENTRY
  ? `${text.slice(0, SHOWN_ENTRY).toWellFormed()}… (${text.length - SHOWN_ENTRY} more characters: read them with scout_brief_read)` : text);
const size = lines => lines.reduce((sum, line) => sum + line.length + 1, 0);
function fit(lines, room) {
  const end = lines.findIndex(line => (room -= line.length + 1) < 0);
  return end < 0 ? lines : lines.slice(0, end);
}

/** The findings and gaps of a brief, each whole, as many as fit. Neither crowds out the other; the rest is counted. */
export function listed(findings, gaps) {
  const all = [findings.map(([head, claim, tail = '']) => entry(head, claim) + tail), gaps.map(gap => entry('Gap: ', gap))];
  const first = fit(all[0], SHOWN_PARTIAL - size(fit(all[1], SHOWN_PARTIAL / 2)));
  const second = fit(all[1], SHOWN_PARTIAL - size(first));
  const hidden = [all[0].length - first.length, all[1].length - second.length];
  return [...first, ...second,
    ...(hidden.some(Boolean) ? [`${hidden[0]} findings and ${hidden[1]} gaps are not shown here. Read them with scout_brief_read.`] : [])];
}

/** @param {{brief: ReturnType<typeof import('../lib/brief.mjs').validateBrief>, issue?: string, refusedPath?: string}} result */
export function partialAnswer({ brief, issue, refusedPath }) {
  const cited = brief.findings.filter(finding => ['supported', 'conflicting'].includes(finding.status) && finding.citations.length > 0);
  return [
    cited.length > 0
      ? 'Scout returned a partial brief with citation-checked findings. Research is incomplete.'
      : 'Scout research is incomplete. A research record was saved; this is not task completion.',
    ...(issue === 'BRIEF_UPDATE_REJECTED' ? ['The final brief update was not saved. This reference retains the previous validated draft unchanged; it does not include the rejected update.',
      ...(refusedPath ? [`If the output limit of the model cut the update, its end is missing. What there is of it lies, unchecked, in ${refusedPath}`] : [])] : []),
    `Evidence-cited findings: ${cited.length}; unverified findings: ${brief.findings.filter(finding => finding.status === 'unverified').length}. Citation validation is not independent approval.`,
    ...listed(brief.findings.map(finding => [`- ${finding.status}: `, finding.claim]), brief.gaps),
    'Read only missing citation details with scout_brief_read. Reuse findings and disclose gaps. Stop when the remaining gaps need a user decision or a real test. Do not repeat completed retrievals automatically.',
  ].join('\n');
}

export async function writeBeside(briefPath, kind, text) {
  const path = join(dirname(briefPath), `${digest(text)}.${kind}`), draft = `${path}.${randomUUID()}.tmp`;
  try {
    // A file under the final name is always whole, also after a crash or on a full disk.
    await writeFile(draft, text, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    await rename(draft, path);
    return path;
  } catch {
    await rm(draft, { force: true }).catch(() => {});
    return undefined;
  }
}

/** A very long answer is shown up to a point that names the file with the whole. */
export async function shownAnswer(answer, briefPath) {
  if (answer.length <= SHOWN_ANSWER) return answer;
  const path = await writeBeside(briefPath, 'answer.md', answer);
  return `${answer.slice(0, SHOWN_ANSWER).toWellFormed()}\n\n[These are the first ${SHOWN_ANSWER} of ${answer.length} characters. ` +
    `${path ? `Scout saved the whole answer: ${path}` : 'The whole answer could not be written to a file; the brief below holds its findings'} ]`;
}

/** Large pages go into a file. The session keeps their addresses, hashes and sizes. */
export async function keepPages(sources, briefPath) {
  if (!Array.isArray(sources) || sources.reduce((sum, source) => sum + source.text.length, 0) <= SESSION_PAGES) return { sources };
  const sourcesPath = await writeBeside(briefPath, 'sources.json', JSON.stringify(sources));
  if (!sourcesPath) return { sources };
  return { sourcesPath, sources: sources.map(({ text, ...source }) => ({ ...source, characters: text.length })) };
}
