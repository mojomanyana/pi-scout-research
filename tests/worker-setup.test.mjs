import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, cp, writeFile, readFile, chmod, rm, appendFile, readdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { join, basename, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createWorkerSetup } from '../lib/worker-setup.mjs';

const moduleUrl = new URL('../lib/worker-setup.mjs', import.meta.url);
const product = fileURLToPath(new URL('../', import.meta.url));
// Windows cannot execute a shebang. Start the same disposable CLI with Node
// there. Keep the production spawn path and process-group checks on Linux.
// Neither path calls a system Docker client.
function fixtureSpawn(executable, args, options) {
  // Fake clients only need their test state and the fixture's search path.
  // Never forward a real profile or provider credentials to these scripts.
  const env = Object.fromEntries(Object.entries(options.env).filter(([key]) =>
    key.startsWith('SCOUT_TEST_') || key === 'PATH'));
  if (process.platform !== 'win32') return spawn(executable, args, { ...options, env });
  if (executable !== options.env.PI_SCOUT_DOCKER_PATH) throw Error('Unexpected fixture client');
  return spawn(process.execPath, [executable, ...args], { ...options, env });
}
const runnerSetup = `import { spawn } from 'node:child_process';
import { createWorkerSetup } from ${JSON.stringify(moduleUrl.href)};
const prepareWorker = createWorkerSetup({ spawn: ${fixtureSpawn.toString()} });
`;

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'scout-setup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageRoot = join(root, 'package'), cacheRoot = join(root, 'cache'), bin = join(root, 'bin');
  await mkdir(bin); await mkdir(packageRoot);
  for (const path of ['Dockerfile', '.dockerignore', 'lib', 'research', 'worker']) {
    await cp(join(product, path), join(packageRoot, path), { recursive: true });
  }
  const state = join(root, 'state.json'), log = join(root, 'calls.jsonl');
  await writeFile(state, '{}');
  const fake = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const client = path.basename(process.argv[1]);
fs.appendFileSync(process.env.SCOUT_TEST_LOG, JSON.stringify({ client, args, pid: process.pid }) + '\\n');
const prefix = args[0] === '--host' ? 2 : 0;
const command = args[prefix];
if (command === '--version') {
  if (client === 'docker' && process.env.SCOUT_TEST_STUB) {
    console.error("The command 'docker' could not be found in this WSL 2 distro."); process.exit(1);
  }
  console.log('Docker version test'); process.exit(0);
}
if (command === 'info') {
  if (process.env.SCOUT_TEST_STOPPED === client) {
    console.error('permission denied on private-local-engine'); process.exit(1);
  }
  console.log('linux'); process.exit(0);
}
if (command === 'image') {
  const images = JSON.parse(fs.readFileSync(process.env.SCOUT_TEST_STATE, 'utf8'));
  const selected = images[args.at(-1)] || Object.values(images).find(image => image.Id === args.at(-1));
  if (!selected) { console.error('Error: No such image'); process.exit(1); }
  console.log(JSON.stringify([selected])); process.exit(0);
}
if (command === 'build') {
  if (process.env.SCOUT_TEST_FAIL) { console.error('private diagnostic must not escape'); process.exit(5); }
  if (process.env.SCOUT_TEST_FLOOD) { process.stdout.write('x'.repeat(2 * 1024 * 1024)); setTimeout(() => {}, 10000); }
  else setTimeout(() => {
    const tag = args[args.indexOf('--tag') + 1];
    const label = args[args.indexOf('--label') + 1];
    const hash = label.slice(label.indexOf('=') + 1);
    const images = JSON.parse(fs.readFileSync(process.env.SCOUT_TEST_STATE, 'utf8'));
    images[tag] = { Id: 'sha256:' + hash, Config: { Labels: { 'pi-scout.worker-source': hash } } };
    fs.writeFileSync(process.env.SCOUT_TEST_STATE, JSON.stringify(images));
  }, Number(process.env.SCOUT_TEST_BUILD_DELAY || 0));
} else process.exit(9);
`;
  for (const name of ['docker', 'docker.exe']) {
    await writeFile(join(bin, name), fake); await chmod(join(bin, name), 0o700);
  }
  await writeFile(join(bin, 'wslpath'), `#!${process.execPath}
console.log('C:\\\\package');
`);
  await chmod(join(bin, 'wslpath'), 0o700);
  const env = { PI_SCOUT_DOCKER_PATH: join(bin, 'docker'), PATH: bin,
    SCOUT_TEST_STATE: state, SCOUT_TEST_LOG: log, WSL_DISTRO_NAME: 'Test' };
  const prepare = createWorkerSetup({ desktopPath: join(bin, 'docker.exe'), spawn: fixtureSpawn });
  return { root, packageRoot, cacheRoot, state, log, bin, env, prepare,
    run: changes => prepare({ packageRoot, cacheRoot, env, ...changes }),
    calls: async () => {
      try { return (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); }
      catch (failure) { if (failure.code === 'ENOENT') return []; throw failure; }
    } };
}

function processRun(script, args, env) {
  return new Promise((resolve, reject) => {
    // Use only the disposable environment. A parent image or mode override
    // would bypass the cold build or stop the runner before it takes a lock.
    const child = spawn(process.execPath, [script, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', value => { stdout += value; }); child.stderr.on('data', value => { stderr += value; });
    child.on('error', reject); child.on('close', code => resolve({ code, stdout, stderr, pid: child.pid }));
  });
}

test('Docker COPY inputs load and initialize the actual worker research module', async t => {
  const root = await mkdtemp(join(tmpdir(), 'scout-copy-closure-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dockerfile = await readFile(join(product, 'Dockerfile'), 'utf8');
  for (const line of dockerfile.split(/\r?\n/).filter(line => line.startsWith('COPY '))) {
    const parts = line.trim().split(/\s+/).slice(1), destination = parts.pop();
    if (destination !== './') assert.equal(parts.shift(), '--chmod=0444', 'Runtime files must be readable by the worker user');
    assert.ok(destination.startsWith('./'), 'The packaging fixture expects a relative COPY destination');
    for (const source of parts) {
      assert.ok(!source.startsWith('--') && !source.includes('*'), 'Handle new COPY syntax explicitly');
      const target = join(root, destination, destination.endsWith('/') ? basename(source) : '');
      await mkdir(dirname(target), { recursive: true });
      await cp(join(product, source), target);
    }
  }
  const { createResearch } = await import(pathToFileURL(join(root, 'worker/research.mjs')).href);
  const research = createResearch({ requestId: 'copy-closure', mode: 'offline',
    question: 'What does the supplied evidence establish?', scope: 'Synthetic empty-source packaging check.', sources: [] }, join(root, 'briefs'));
  await research.initialize();
  assert.equal(research.currentBrief().version, 1);
  assert.equal(research.hasModelBrief(), false);
  assert.deepEqual(research.tools.map(tool => tool.name), ['research_sources', 'research_read', 'research_brief']);
});

test('cold build uses exact source identity; warm sessions reuse it and changed inputs rebuild', async t => {
  const fx = await fixture(t), stages = [];
  const cold = await fx.run({ onProgress: event => stages.push(event.stage) });
  assert.equal(cold.mode, 'public'); assert.match(cold.image, /^sha256:[a-f0-9]{64}$/);
  assert.deepEqual(stages, ['checking', 'building', 'ready']);
  assert.deepEqual(await fx.run(), cold);
  assert.equal((await fx.calls()).filter(call => call.args.includes('build')).length, 1);
  await appendFile(join(fx.packageRoot, 'research', 'SKILL.md'), '\nNew packaged instruction.\n');
  const changed = await fx.run();
  assert.notEqual(changed.image, cold.image);
  assert.equal((await fx.calls()).filter(call => call.args.includes('build')).length, 2);
  await appendFile(join(fx.packageRoot, 'lib', 'brief-reference.mjs'), '\n// Updated brief retention.\n');
  const briefChanged = await fx.run();
  assert.notEqual(briefChanged.image, changed.image, 'Brief reference code must be bound to the worker image');
  assert.equal((await fx.calls()).filter(call => call.args.includes('build')).length, 3);
  assert.ok((await fx.calls()).every(call => !call.args.some(arg => ['rmi','images','prune','rm'].includes(arg))),
    'Rebuilding must not prune images used by other Pi sessions');
  assert.deepEqual(await readdir(fx.cacheRoot), []);
});

test('separate Pi processes share one cold build and receive the same immutable image', async t => {
  const fx = await fixture(t);
  const runner = join(fx.root, 'runner.mjs');
  await writeFile(runner, `${runnerSetup}
console.log(JSON.stringify(await prepareWorker({ packageRoot: process.argv[2], cacheRoot: process.argv[3] })));
`);
  const env = { ...fx.env, SCOUT_TEST_BUILD_DELAY: '400' };
  const runs = await Promise.all(Array.from({ length: 3 }, () => processRun(runner, [fx.packageRoot, fx.cacheRoot], env)));
  for (const run of runs) assert.equal(run.code, 0, run.stderr);
  assert.equal(new Set(runs.map(run => JSON.parse(run.stdout).image)).size, 1);
  assert.equal((await fx.calls()).filter(call => call.args.includes('build')).length, 1);
  assert.deepEqual(await readdir(fx.cacheRoot), []);
});

test('explicit image and offline mode are respected; invalid or missing override never builds', async t => {
  const fx = await fixture(t), selected = `sha256:${'d'.repeat(64)}`;
  await writeFile(fx.state, JSON.stringify({ selected: { Id: selected, Config: {} } }));
  const value = await fx.run({ env: { ...fx.env, PI_SCOUT_WORKER_IMAGE: selected, PI_SCOUT_WORKER_MODE: 'offline', PI_SCOUT_DOCKER_HOST: 'unix:///selected.sock' } });
  assert.equal(value.image, selected); assert.equal(value.mode, 'offline');
  assert.deepEqual(value.dockerArgs, ['--host', 'unix:///selected.sock']);
  await assert.rejects(fx.run({ env: { ...fx.env, PI_SCOUT_WORKER_IMAGE: 'mutable:latest' } }), { code: 'SETUP_IMAGE' });
  await assert.rejects(fx.run({ env: { ...fx.env, PI_SCOUT_WORKER_IMAGE: `sha256:${'e'.repeat(64)}` } }), { code: 'SETUP_IMAGE_MISSING' });
  assert.equal((await fx.calls()).filter(call => call.args.includes('build')).length, 0);
});

test('only a missing default CLI or WSL stub selects the Desktop fallback; stopped and explicit clients stay selected', {
  skip: process.platform !== 'linux' && 'WSL client selection needs Linux',
}, async t => {
  const fx = await fixture(t);
  const defaultEnv = { ...fx.env, DOCKER_HOST: '', DOCKER_CONTEXT: '' };
  delete defaultEnv.PI_SCOUT_DOCKER_PATH;
  const stub = await fx.run({ env: { ...defaultEnv, SCOUT_TEST_STUB: '1' } });
  assert.equal(stub.dockerPath, join(fx.bin, 'docker.exe'));
  assert.deepEqual(stub.dockerArgs, ['--host', 'npipe:////./pipe/dockerDesktopLinuxEngine']);
  const before = (await fx.calls()).length;
  await assert.rejects(fx.run({ env: { ...defaultEnv, SCOUT_TEST_STOPPED: 'docker' } }), { code: 'DOCKER_UNAVAILABLE' });
  assert.ok((await fx.calls()).slice(before).every(call => call.client === 'docker'));
  await assert.rejects(fx.run({ env: { ...fx.env, PI_SCOUT_DOCKER_PATH: join(fx.root, 'absent') } }), { code: 'DOCKER_MISSING' });
  await rm(join(fx.bin, 'docker'));
  const missing = await fx.run({ env: { ...defaultEnv, PI_SCOUT_DOCKER_HOST: 'tcp://selected:2375' } });
  assert.equal(missing.dockerPath, join(fx.bin, 'docker.exe'));
  assert.deepEqual(missing.dockerArgs, ['--host', 'tcp://selected:2375']);
  for (const selected of [{ DOCKER_HOST: 'tcp://standard:2375' }, { DOCKER_CONTEXT: 'my-engine' }]) {
    const standard = await fx.run({ env: { ...defaultEnv, ...selected } });
    assert.deepEqual(standard.dockerArgs, [], 'Standard Docker selection must not be redirected to the Desktop pipe');
  }
});

test('engine access denial stays on the selected endpoint, redacts diagnostics and permits a retry', async t => {
  const fx = await fixture(t);
  const endpoint = 'npipe:////./pipe/fixture-engine';
  const env = { ...fx.env, PI_SCOUT_DOCKER_HOST: endpoint };
  await assert.rejects(fx.run({ env: { ...env, SCOUT_TEST_STOPPED: 'docker' } }), failure => {
    assert.equal(failure.code, 'DOCKER_UNAVAILABLE');
    assert.doesNotMatch(failure.message, /private-local-engine|fixture-engine/);
    return true;
  });
  assert.deepEqual((await fx.calls()).map(({client, args}) => [client, ...args]), [
    ['docker', '--host', endpoint, '--version'],
    ['docker', '--host', endpoint, 'info', '--format', '{{.OSType}}'],
  ]);
  assert.match((await fx.run({env})).image, /^sha256:[a-f0-9]{64}$/);
  assert.equal((await fx.calls()).filter(call => call.args.includes('build')).length, 1);
  assert.deepEqual(await readdir(fx.cacheRoot), []);
});

test('build failure releases its lock and gives a sanitized retryable error', async t => {
  const fx = await fixture(t);
  await assert.rejects(fx.run({ env: { ...fx.env, SCOUT_TEST_FAIL: '1' } }), failure => {
    assert.equal(failure.code, 'SETUP_BUILD'); assert.doesNotMatch(failure.message, /private diagnostic/); return true;
  });
  assert.deepEqual(await readdir(fx.cacheRoot), []);
  assert.match((await fx.run()).image, /^sha256:/);
});

test('cancellation stops the owned build before releasing the lock; captured output is bounded', async t => {
  const fx = await fixture(t), controller = new AbortController();
  let builtPid;
  const work = fx.run({ signal: controller.signal, env: { ...fx.env, SCOUT_TEST_BUILD_DELAY: '30000' } });
  for (let n = 0; n < 200; n++) {
    builtPid = (await fx.calls()).find(call => call.args.includes('build'))?.pid;
    if (builtPid) break;
    await delay(10);
  }
  assert.ok(builtPid, 'Build must have started before cancellation');
  controller.abort();
  await assert.rejects(work, { code: 'SETUP_CANCELLED' });
  assert.throws(() => process.kill(builtPid, 0), { code: 'ESRCH' });
  assert.deepEqual(await readdir(fx.cacheRoot), []);
  await assert.rejects(fx.run({ env: { ...fx.env, SCOUT_TEST_FLOOD: '1' } }), { code: 'SETUP_OUTPUT_LIMIT' });
  assert.deepEqual(await readdir(fx.cacheRoot), []);
});

test('a live setup owner is never reclaimed; waits cancel and dead owners can be recovered', async t => {
  const fx = await fixture(t);
  await fx.run();
  const images = JSON.parse(await readFile(fx.state, 'utf8'));
  const hash = Object.values(images)[0].Config.Labels['pi-scout.worker-source'];
  await writeFile(fx.state, '{}');
  const lock = join(fx.cacheRoot, `${hash}.lock`);
  await mkdir(lock); await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'live', state: 'idle' }));
  const controller = new AbortController();
  let waited = false;
  const waiting = fx.run({ signal: controller.signal, onProgress: ({stage}) => {
    if (stage === 'waiting for another Scout setup') { waited = true; controller.abort(); }
  } });
  await assert.rejects(waiting, { code: 'SETUP_CANCELLED' });
  assert.equal(waited, true);
  assert.equal(JSON.parse(await readFile(join(lock, 'owner.json'), 'utf8')).token, 'live');
  const deadScript = join(fx.root, 'done.mjs'); await writeFile(deadScript, '');
  const completed = await processRun(deadScript, [], fx.env);
  assert.equal(completed.code, 0);
  await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: completed.pid, token: 'dead', state: 'idle' }));
  const recovered = await Promise.all([fx.run(), fx.run(), fx.run()]);
  assert.equal(new Set(recovered.map(value => value.image)).size, 1);
  assert.deepEqual(await readdir(fx.cacheRoot), []);
});

async function staleFixture(t) {
  const fx = await fixture(t);
  await fx.run();
  const images = JSON.parse(await readFile(fx.state, 'utf8'));
  const hash = Object.values(images)[0].Config.Labels['pi-scout.worker-source'];
  await writeFile(fx.state, '{}');
  const done = join(fx.root, 'done.mjs'); await writeFile(done, '');
  const finished = await processRun(done, [], fx.env);
  assert.equal(finished.code, 0);
  const lock = join(fx.cacheRoot, `${hash}.lock`); await mkdir(lock);
  return { fx, lock, ownerFile: join(lock, 'owner.json'), pid: finished.pid };
}

test('a cancelled waiter cannot reclaim an idle lock even after its owner exits', async t => {
  const { fx, ownerFile, pid } = await staleFixture(t);
  const record = JSON.stringify({ pid, token: 'cancelled', state: 'idle' });
  await writeFile(ownerFile, record);
  const controller = new AbortController();
  await assert.rejects(fx.run({ signal: controller.signal, onProgress: ({stage}) => {
    if (stage === 'waiting for another Scout setup') controller.abort();
  } }), { code: 'SETUP_CANCELLED' });
  assert.equal(await readFile(ownerFile, 'utf8'), record);
  assert.equal((await fx.calls()).filter(call => call.args.includes('build')).length, 1);
});

test('incomplete ownership cannot be reclaimed using a dead PID alone', async t => {
  const { fx, ownerFile, pid } = await staleFixture(t);
  for (const owner of [{ pid, state: 'idle' },
    { pid, state: 'running', token: 'unknown', recoverable: 'false', childPid: pid, processGroup: false }]) {
    const record = JSON.stringify(owner);
    await writeFile(ownerFile, record);
    await assert.rejects(fx.run(), { code: 'SETUP_LOCK_UNCERTAIN' });
    assert.equal(await readFile(ownerFile, 'utf8'), record);
  }
  assert.equal((await fx.calls()).filter(call => call.args.includes('build')).length, 1);
});

test('unconfirmed process settlement keeps the setup lock instead of permitting a duplicate build', async t => {
  const fx = await fixture(t), controller = new AbortController();
  const prepare = createWorkerSetup({
    spawn(executable, args, options) {
      if (!args.includes('build')) return fixtureSpawn(executable, args, options);
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.kill = () => false;
      setTimeout(() => controller.abort(), 20);
      return child;
    },
  });
  await assert.rejects(prepare({ packageRoot: fx.packageRoot, cacheRoot: fx.cacheRoot, env: fx.env, signal: controller.signal }),
    { code: 'SETUP_UNSETTLED' });
  const locks = await readdir(fx.cacheRoot);
  assert.equal(locks.length, 1);
  assert.equal(JSON.parse(await readFile(join(fx.cacheRoot, locks[0], 'owner.json'), 'utf8')).pid, process.pid);
});

test(process.platform === 'win32'
  ? 'parent crash retains uncertain ownership on Windows and blocks a duplicate build'
  : 'parent crash does not authorize a second build while its client remains alive', async t => {
  const fx = await fixture(t);
  const runner = join(fx.root, 'crash-runner.mjs');
  await writeFile(runner, `${runnerSetup}
try { await prepareWorker({ packageRoot: process.argv[2], cacheRoot: process.argv[3] }); }
catch (error) {
  process.stderr.write(String(error.code || error.name));
  process.exitCode = 1;
}
`);
  const parent = spawn(process.execPath, [runner, fx.packageRoot, fx.cacheRoot], {
    env: { ...fx.env, SCOUT_TEST_BUILD_DELAY: '1200' }, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let failure = '';
  parent.stderr.on('data', chunk => { failure = (failure + chunk).slice(-100); });
  const exited = new Promise(resolve => parent.once('close', resolve));
  t.after(() => { try { parent.kill('SIGKILL'); } catch {} });
  let client, owner;
  // Wait for the running-owner handshake rather than assuming how quickly
  // four child processes start on a loaded machine.
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (parent.exitCode !== null) {
      await exited;
      assert.fail('Runner exited before the build handshake. Exit ' + parent.exitCode + ', code ' + failure);
    }
    client = (await fx.calls()).find(call => call.args.includes('build'));
    const locks = await readdir(fx.cacheRoot).catch(() => []);
    owner = undefined;
    if (locks[0]) {
      // The initial exclusive write may still be creating this record. Wait for
      // the running-owner handshake. Other I/O errors still fail the test.
      try { owner = JSON.parse(await readFile(join(fx.cacheRoot, locks[0], 'owner.json'), 'utf8')); }
      catch (error) { if (!(error instanceof SyntaxError) && error.code !== 'ENOENT') throw error; }
    }
    if (client && owner?.state === 'running' && owner.childPid === client.pid) break;
    await delay(10);
  }
  assert.ok(client, 'Build never started');
  assert.equal(owner?.state, 'running');
  assert.equal(owner.childPid, client.pid);
  assert.doesNotThrow(() => process.kill(client.pid, 0));
  assert.equal(parent.kill('SIGKILL'), true); await exited;
  if (process.platform === 'win32') {
    // The Windows job may stop the child with its parent. Either way the
    // lock must survive because there is no provable process-group cleanup.
    assert.equal(owner.recoverable, false);
    await assert.rejects(fx.run(), { code: 'SETUP_LOCK_UNCERTAIN' });
    const locks = await readdir(fx.cacheRoot);
    assert.equal(locks.length, 1);
    assert.deepEqual(JSON.parse(await readFile(join(fx.cacheRoot, locks[0], 'owner.json'), 'utf8')), owner);
  } else {
    assert.doesNotThrow(() => process.kill(client.pid, 0));
    const controller = new AbortController();
    const waiting = fx.run({ signal: controller.signal, onProgress: ({stage}) => {
      if (stage === 'waiting for another Scout setup') controller.abort();
    } });
    await assert.rejects(waiting, { code: 'SETUP_CANCELLED' });
  }
  assert.equal((await fx.calls()).filter(call => call.args.includes('build')).length, 1);
  await delay(1300); // Let this test's orphaned fake build finish before removing its fixture.
});

test('unknown crashed spawn and incomplete lock fail clearly without replacing uncertain ownership', async t => {
  const { fx, lock, ownerFile, pid: deadParent } = await staleFixture(t);
  for (const state of [{ state: 'starting' },
    { state: 'running', childPid: process.pid, recoverable: false },
    { state: 'running', childPid: deadParent, recoverable: false }]) {
    await writeFile(ownerFile, JSON.stringify({ pid: deadParent, token: 'uncertain', ...state }));
    await assert.rejects(fx.run(), { code: 'SETUP_LOCK_UNCERTAIN' });
    assert.equal(JSON.parse(await readFile(ownerFile, 'utf8')).token, 'uncertain');
  }
  await rm(ownerFile);
  await assert.rejects(fx.run(), { code: 'SETUP_LOCK_UNCERTAIN' });
  assert.deepEqual(await readdir(lock), []);
  assert.equal((await fx.calls()).filter(call => call.args.includes('build')).length, 1);
});
