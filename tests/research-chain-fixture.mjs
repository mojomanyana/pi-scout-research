// Shared by tests that follow a long text the whole way: Pi's parent tools, the runner, a real worker process with
// its own Pi session, the page tools, and back into the store. Only Docker, the web and the model are stand-ins.
// Requires SCOUT_PI_SDK_ROOT. Not a test file itself.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { IMAGE, fakeDocker } from './docker-fixture.mjs';
import { declared } from './pi-session-fixture.mjs';

const product = fileURLToPath(new URL('../', import.meta.url));
const engine = `import { readFileSync } from 'node:fs';
const pages = JSON.parse(readFileSync(new URL('../pages.json', import.meta.url), 'utf8'));
const tool = (name, value) => ({ name, label: name, description: name, parameters: { type: 'object', properties: {}, additionalProperties: true },
  execute: async (_id, args) => ({ content: [{ type: 'text', text: 'ok' }], details: {}, structuredContent: value(args) }) });
export default pi => {
  pi.registerTool(tool('fetch_content', ({ url }) => ({ urls: [Object.hasOwn(pages, url) ? { url, status: 200, content: pages[url] } : { url, status: 404 }] })));
  pi.registerTool(tool('web_search', ({ query }) => ({ queries: [{ query, results: Object.keys(pages).map(url => ({ url, title: url, snippet: 'A page.' })) }] })));
};
`;

/**
 * `pages` is the web: address to text. `script({ turn, tools, last, context, options })` is the model: it returns
 * the text of an answer, one tool call or a list of them (`{ name, arguments }`), or a whole message part to merge.
 */
export async function chain(t, { pages = {}, script, settings = {}, model = {} }) {
  const sdk = process.env.SCOUT_PI_SDK_ROOT;
  const root = await mkdtemp(join(tmpdir(), 'scout-chain-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const scout = join(root, 'scout'), modules = join(root, 'node_modules');
  for (const folder of ['lib', 'extension', 'worker', 'research']) await cp(join(product, folder), join(scout, folder), { recursive: true });
  await mkdir(join(modules, '@earendil-works'), { recursive: true });
  const nested = resolve(sdk, 'node_modules/@earendil-works/pi-ai');
  await symlink(resolve(sdk), join(modules, '@earendil-works/pi-coding-agent'), 'junction');
  await symlink(existsSync(nested) ? nested : resolve(sdk, '../pi-ai'), join(modules, '@earendil-works/pi-ai'), 'junction');
  await mkdir(join(modules, 'pi-web-access/dist'), { recursive: true });
  await writeFile(join(modules, 'pi-web-access/package.json'), JSON.stringify({ name: 'pi-web-access', version: '0.0.0', type: 'module' }));
  await writeFile(join(modules, 'pi-web-access/pages.json'), JSON.stringify(pages));
  await writeFile(join(modules, 'pi-web-access/dist/index.js'), engine);
  const patch = async (file, ...pairs) => {
    let text = await readFile(join(scout, file), 'utf8');
    for (const [from, to] of pairs) { assert.ok(text.includes(from), `${file}: ${from}`); text = text.replace(from, to); }
    await writeFile(join(scout, file), text);
  };
  // The image has its own /workspace. Here each worker gets a new folder.
  await patch('worker/index.mjs', ['{ signal: controller.signal }', '{ signal: controller.signal, cwd: process.env.SCOUT_TEST_WORKSPACE }']);
  await patch('extension/worker.ts', ['../lib/docker-worker.mjs', '../lib/fixture-runner.mjs'], ['../lib/worker-setup.mjs', '../lib/fixture-setup.mjs']);
  const key = `scout-chain-${randomUUID()}`;
  let workers = 0, stderr = '';
  const docker = fakeDocker({ worker: ({ stdio }) => {
    const child = spawn(process.execPath, [join(scout, 'worker/index.mjs')], { stdio, windowsHide: true,
      env: { ...process.env, SCOUT_TEST_WORKSPACE: join(root, `workspace-${++workers}`) } });
    child.stderr.on('data', chunk => { stderr += chunk; });
    return child;
  } });
  globalThis[Symbol.for(key)] = docker.run;
  await writeFile(join(scout, 'lib/fixture-runner.mjs'), `export const runScout = options => globalThis[Symbol.for(${JSON.stringify(key)})](options);\n`);
  await writeFile(join(scout, 'lib/fixture-setup.mjs'), `export const prepareWorker = async () => ({ image: '${IMAGE}', mode: 'public', dockerPath: 'fixture-docker', dockerArgs: [] });\n`);
  const values = { PI_SCOUT_BRIEFS: join(root, 'briefs'), PI_CODING_AGENT_DIR: join(root, 'agent'), PI_SCOUT_WORKER_IMAGE: undefined,
    PI_SCOUT_WORKER_MODE: undefined, PI_SCOUT_CATALOG: undefined, PI_SCOUT_WEB_PROFILE: undefined, PI_SCOUT_MODEL: undefined, PI_SCOUT_THINKING: undefined,
    PI_SCOUT_MAX_TOKENS: undefined, PI_SCOUT_MAX_CALLS: undefined, PI_SCOUT_MAX_SEARCHES: undefined, PI_SCOUT_DIRECT_URLS: undefined, ...settings };
  const before = Object.fromEntries(Object.keys(values).map(name => [name, process.env[name]]));
  const apply = map => { for (const [name, value] of Object.entries(map)) value === undefined ? delete process.env[name] : process.env[name] = value; };
  apply(values);
  t.after(() => { apply(before); delete globalThis[Symbol.for(key)]; });

  const { loadExtensions, createExtensionRuntime } = await import(pathToFileURL(resolve(sdk, 'dist/core/extensions/loader.js')).href);
  const { createEventBus } = await import(pathToFileURL(resolve(sdk, 'dist/core/event-bus.js')).href);
  const runtime = createExtensionRuntime(), entries = [], requests = [];
  runtime.getThinkingLevel = () => 'off';
  runtime.appendEntry = (customType, data) => entries.push({ type: 'custom', customType, data });
  const loaded = await loadExtensions(['worker.ts', 'briefs.ts'].map(file => join(scout, 'extension', file)), root, createEventBus(), runtime);
  assert.deepEqual(loaded.errors, []);
  const tool = name => loaded.extensions.map(extension => extension.tools.get(name)).find(Boolean).definition;
  const selected = { provider: 'fixture', id: 'subject', name: 'Fixture', api: 'fixture-api', baseUrl: 'https://provider.invalid', reasoning: false,
    input: ['text'], contextWindow: 200000, maxTokens: 8192, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, ...model };
  const streamSimple = (_model, context, options) => ({ result: async () => {
    requests.push(context);
    const last = context.messages.findLast(message => message.role === 'toolResult');
    let reply;
    try {
      reply = await script({ turn: requests.length, tools: [...declared(context)], context, options,
        last: last && JSON.parse(last.content[0].text.startsWith('{') ? last.content[0].text : JSON.stringify(last.content[0].text)) });
    } catch (error) { mistake ??= error; throw error; }
    const calls = typeof reply === 'string' ? undefined : [reply.content ? [] : reply].flat();
    const content = calls ? calls.map((call, i) => ({ type: 'toolCall', id: `call-${requests.length}-${i}`, ...call })) : [{ type: 'text', text: reply }];
    // Four characters to a token, as real providers count plain English.
    const input = Math.ceil(JSON.stringify(context).length / 4), output = Math.ceil(JSON.stringify(content).length / 4);
    return { role: 'assistant', api: selected.api, provider: selected.provider, model: selected.id, timestamp: Date.now(), content,
      stopReason: calls ? 'toolUse' : 'stop', usage: { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, ...(reply.content ? reply : {}) };
  } });
  const ctx = { cwd: root, model: selected, modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true }), streamSimple },
    sessionManager: { getSessionId: () => 'chain', getBranch: () => entries } };
  // A failed check inside the script would otherwise look like a provider that is down.
  let mistake;
  const call = async (name, args) => {
    const result = await tool(name).execute(name, args, new AbortController().signal, undefined, ctx);
    if (mistake?.name === 'AssertionError') throw mistake;
    return result;
  };
  return { root, entries, requests, docker: docker.state, stderr: () => stderr, tool,
    research: args => call('scout_research', args), read: args => call('scout_brief_read', args) };
}
