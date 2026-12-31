// Shared by tests of the worker runner: a Docker client that starts nothing, or one local process. Not a test file itself.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { createDockerRunner } from '../lib/docker-worker.mjs';

export const IMAGE = 'sha256:' + 'a'.repeat(64);
const ID = 'b'.repeat(64);
export const model = { provider: 'fixture', id: 'model', name: 'Fixture', reasoning: false, input: ['text'],
  contextWindow: 4096, maxTokens: 512, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
export const request = { type: 'start', version: 2, mode: 'offline', requestId: 'fixture-request', question: 'What evidence is available?', scope: 'Supplied sources only', sources: [], model };
export const complete = () => ({ type: 'result', version: 1, requestId: request.requestId, status: 'incomplete', answer: 'No source was supplied.',
  sources: [], brief: { question: request.question, scope: request.scope, questions: [], doneWhen: 'Identify evidence gaps', findings: [], gaps: ['No source supplied'] } });

/** `options.worker` starts a real process in place of the scripted container. */
export function fakeDocker(options = {}) {
  const state = { calls: [], frames: [], exists: false, started: false, closed: false, killed: false, modelResponses: [] };
  const image = { Id: IMAGE, Os: 'linux', Config: { User: '1000:1000', WorkingDir: '/workspace',
    Entrypoint: ['node', '/opt/scout/worker/index.mjs'], Cmd: [], Env: ['PATH=/usr/local/bin:/usr/bin'], Volumes: null } };
  let owner, name, mode;
  const inspect = () => ({ Id: ID, Image: IMAGE, Config: { ...image.Config, OpenStdin: true,
    Labels: { 'pi-scout.worker-owner': owner } }, Mounts: [],
    HostConfig: { NetworkMode: mode, LogConfig: { Type: 'none' }, Init: true, ReadonlyRootfs: true, Privileged: false, Binds: null, VolumesFrom: null,
      CapDrop: ['ALL'], CapAdd: null, Devices: [], DeviceRequests: [], SecurityOpt: ['no-new-privileges'],
      Memory: 1073741824, MemorySwap: 1073741824, NanoCpus: 2000000000, PidsLimit: 128,
      Tmpfs: { '/workspace': 'rw,nosuid,nodev,size=128m,uid=1000,gid=1000,mode=700', '/tmp': 'rw,nosuid,nodev,size=128m,mode=1777' } },
    State: { Running: state.started && !state.closed, ExitCode: state.closed ? (options.workerExit ?? 0) : 0, OOMKilled: false },
  });
  const spawn = (path, args, launch) => {
    state.calls.push({ path, args, launch });
    if (args[0] === 'start' && options.worker) {
      const worker = options.worker(launch);
      state.started = true;
      worker.once('exit', code => { state.closed = true; options.workerExit = code; });
      return worker;
    }
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    let closed = false;
    function close(code = 0) {
      if (closed) return;
      closed = true;
      if (args[0] === 'start') state.closed = true;
      child.stdout.end(); child.stderr.end(); child.emit('close', code, null);
    }
    function emit(frame) { if (!closed) child.stdout.write(JSON.stringify(frame) + '\n'); }
    function finish(frame = complete()) { emit(frame); queueMicrotask(() => close(options.workerExit ?? 0)); }
    child.stdin = new Writable({ write(chunk, _encoding, callback) {
      try {
        const frame = JSON.parse(chunk.toString()); state.frames.push(frame);
        if (frame.type === 'start') {
          if (options.onStart) options.onStart({ emit, finish, child, close, state });
          else emit({ type: 'model_request', id: 'm1', context: { systemPrompt: 'Synthetic', messages: [], tools: [] } });
        } else if (frame.type === 'model_response') {
          state.modelResponses.push(frame);
          if (options.onModelResponse) options.onModelResponse({ frame, emit, finish, child, close, state });
          else setImmediate(() => finish());
        }
        else if (frame.type === 'discovery_result') { options.onDiscoveryResult?.({ frame, emit, finish }); }
        else if (frame.type === 'model_error' && options.onModelError) options.onModelError({ frame, finish });
        else if (frame.type === 'model_error') { setImmediate(() => { emit(options.modelErrorFrame ?? { type: 'error', message: frame.message }); queueMicrotask(() => close(1)); }); }
        callback();
      } catch (error) { callback(error); }
    } });
    child.kill = () => { state.killed = true; queueMicrotask(() => close(137)); return true; };
    queueMicrotask(() => {
      child.emit('spawn');
      if (args[0] === 'image') { child.stdout.write(JSON.stringify([options.image ?? image])); close(); }
      else if (args[0] === 'create') {
        state.exists = true; owner = args[args.indexOf('--label') + 1].split('=')[1];
        name = args[args.indexOf('--name') + 1]; mode = args[args.indexOf('--network') + 1];
        child.stdout.write(ID + '\n'); close(options.createFail ? 1 : 0);
      } else if (args[0] === 'inspect') {
        if (!state.exists) close(1);
        else { const value = inspect(); options.mutateInspect?.(value); child.stdout.write(JSON.stringify([value])); close(); }
      } else if (args[0] === 'start') { state.started = true; }
      else if (args[0] === 'rm') { assert.equal(args.at(-1), ID); if (!options.removeFail) state.exists = false; close(options.removeFail ? 1 : 0); }
      else if (args[0] === 'ps') { if (state.exists) child.stdout.write(ID + '\n'); close(); }
      else throw Error('Unexpected Docker command: ' + args[0]);
    });
    return child;
  };
  return { state, spawn, run: createDockerRunner({ spawn }) };
}
