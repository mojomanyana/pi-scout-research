// The worker with the packages of its own lock file, as the image installs them. Only Docker and the model are stand-ins.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRequest } from '../lib/worker-protocol.mjs';
import { IMAGE, fakeDocker } from './docker-fixture.mjs';
import { declared } from './pi-session-fixture.mjs';

const product = fileURLToPath(new URL('../', import.meta.url));
const read = file => readFile(join(product, file), 'utf8');
const pinned = JSON.parse(await read('worker/runtime/package.json')).dependencies['@earendil-works/pi-coding-agent'];

test('the worker, its lock file, the package and the checks name the same version of Pi', async () => {
  const { packages } = JSON.parse(await read('worker/runtime/package-lock.json'));
  const locked = Object.entries(packages).filter(([path]) => /node_modules\/@earendil-works\/[^/]+$/.test(path));
  assert.ok(locked.length >= 8);
  for (const [path, { version, integrity }] of locked) assert.ok(version === pinned && integrity, path);
  assert.equal(packages[''].dependencies['@earendil-works/pi-coding-agent'], pinned);
  assert.equal(JSON.parse(await read('package.json')).peerDependencies['@earendil-works/pi-coding-agent'], `>=${pinned}`);
  for (const file of ['.github/workflows/ci.yml', 'tests/README.md'])
    assert.deepEqual([...(await read(file)).matchAll(/@earendil-works\/(pi-[a-z-]+)@([\w.-]+)/g)].map(([, name, version]) => [name, version]),
      [['pi-coding-agent', pinned], ['pi-ai', pinned]], file);
});

const runtime = process.env.SCOUT_TEST_WORKER_RUNTIME;
test('the worker with its locked packages checks the version of Pi, loads the web engine and completes a scripted request', {
  skip: !runtime && 'Set SCOUT_TEST_WORKER_RUNTIME to a folder with the installed worker/runtime.', timeout: 60000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'scout-runtime-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  for (const folder of ['lib', 'research', 'worker']) await cp(join(product, folder), join(root, folder), { recursive: true });
  await symlink(resolve(runtime, 'node_modules'), join(root, 'node_modules'), 'junction');
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(PI|SCOUT)_/.test(name)));
  const worker = (args, options) => spawn(process.execPath, [join(root, 'worker/index.mjs'), ...args], { env, windowsHide: true, ...options });
  const check = async version => {
    await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module', dependencies: { '@earendil-works/pi-coding-agent': version } }));
    const child = worker(['--check-startup'], { stdio: ['ignore', 'ignore', 'pipe'] });
    let said = '';
    child.stderr.on('data', chunk => { said += chunk; });
    return { code: (await once(child, 'close'))[0], said };
  };
  const wrong = await check('0.0.0');
  assert.equal(wrong.code, 1);
  assert.ok(wrong.said.includes(`pi-coding-agent ${pinned} is installed instead of 0.0.0`), wrong.said);
  // The check also wants the user of the image.
  const right = await check(pinned);
  assert.equal(right.code, process.getuid?.() === 1000 ? 0 : 1, right.said);
  assert.doesNotMatch(right.said, /is installed instead of/);

  // The image has its own /workspace.
  const entry = join(root, 'worker/index.mjs'), source = await readFile(entry, 'utf8'), from = '{ signal: controller.signal }';
  assert.ok(source.includes(from));
  await mkdir(join(root, 'workspace'));
  await writeFile(entry, source.replace(from, `{ signal: controller.signal, cwd: ${JSON.stringify(join(root, 'workspace'))} }`));
  const model = { provider: 'fixture', id: 'local', name: 'local', input: ['text'], reasoning: false,
    contextWindow: 32000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const request = createRequest({ model, mode: 'public', question: 'How many bins are in stock?', scope: 'The public inventory' });
  const steps = [[{ type: 'toolCall', id: 'brief', name: 'research_brief', arguments: {
    questions: [], doneWhen: 'Report the count.', findings: [], gaps: ['No inventory rows provided.'] } }],
  [{ type: 'text', text: 'There are no inventory rows to count.' }]];
  const contexts = [];
  const { result, runtime: run } = await fakeDocker({ worker: ({ stdio }) => worker([], { stdio }) }).run({ request, image: IMAGE,
    onModelRequest: async context => {
      contexts.push(context);
      return { role: 'assistant', provider: model.provider, model: model.id, api: 'scout-host-bridge', timestamp: Date.now(),
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { ...model.cost, total: 0 } },
        content: steps[contexts.length - 1], stopReason: contexts.length === 1 ? 'toolUse' : 'stop' };
    } });
  // The engine is loaded, or public research would have been refused. The model is offered only Scout's own tools.
  assert.deepEqual([...declared(contexts[0])].sort(), ['research_brief', 'research_fetch', 'research_read', 'research_search', 'research_sources']);
  assert.equal(contexts.length, 2);
  assert.equal(result.status, 'incomplete');
  assert.equal(result.answer, 'There are no inventory rows to count.');
  assert.deepEqual(result.brief.gaps, ['No inventory rows provided.']);
  assert.equal(result.usage.modelCalls, 2);
  assert.equal(run.cleanup.confirmed, true);
});
