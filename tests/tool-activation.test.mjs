import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { branchUsesScout, readsScoutSkill, researchRequested, scoutToolsFor, SCOUT_TOOL_NAMES } from '../lib/tool-activation.mjs';

const product = fileURLToPath(new URL('../', import.meta.url));
const skillFiles = ['research/SKILL.md', 'scout-public/SKILL.md'].map(file => join(product, file));
const coding = 'Add a --verbose flag to the CLI in src/cli.js and a test for it.';

test('only research requests, Scout skills or catalog requests with local sources ask for Scout tools', () => {
  for (const prompt of [coding, 'Fix the failing test in research.test.js', 'Refactor the scouting helper', 'Rename researcher_id', 'Edit src/research/index.ts', 'Rename scout_helper', '', undefined,
    'Update the catalog page layout'])
    assert.equal(researchRequested(prompt), false, String(prompt));
  for (const prompt of ['Use Scout to compare the Node.js support policies.', 'Research the current LTS schedule.',
    'Please fact-check this claim', 'Answer and cite your sources.', 'Delegate this to scout-public.', 'Call scout_research.', '<skill name="research" location="/x/SKILL.md">\nbody\n</skill>',
    '<skill name="scout-public" location="/x/SKILL.md">\nbody\n</skill>'])
    assert.equal(researchRequested(prompt), true, prompt);
  assert.equal(researchRequested('Check the catalog for the upload limit'), false);
  assert.equal(researchRequested('Check the catalog for the upload limit', { localSources: true }), true);
});

test('local-source tools are declared only when an operator source is configured; research_brief always', () => {
  assert.deepEqual(scoutToolsFor(), ['scout_research', 'scout_brief_read', 'research_brief']);
  assert.deepEqual(scoutToolsFor({ localSources: true }).sort(), [...SCOUT_TOOL_NAMES].sort());
  assert.equal(branchUsesScout([{ type: 'custom', customType: 'pi-daddy:work-mode:v1' }]), false);
  assert.equal(branchUsesScout([{ type: 'custom', customType: 'scout-brief-v2' }]), true);
  assert.equal(branchUsesScout(undefined), false);
});

test('only a read of this package\'s own skill file counts as loading a Scout skill', () => {
  assert.equal(readsScoutSkill({ path: skillFiles[0] }, '/elsewhere', skillFiles), true);
  assert.equal(readsScoutSkill({ path: 'research/SKILL.md' }, product, skillFiles), true);
  assert.equal(readsScoutSkill({ path: 'scout-public/SKILL.md' }, product, skillFiles), true);
  assert.equal(readsScoutSkill({ path: 'research/SKILL.md' }, tmpdir(), skillFiles), false);
  assert.equal(readsScoutSkill({ path: join(product, 'README.md') }, product, skillFiles), false);
  assert.equal(readsScoutSkill({}, product, skillFiles), false);
});

// A real Pi session with Scout's three extensions and a scripted provider. Each request's declared
// tools are reconstructed from Pi's own tool-change system messages, the same data a provider receives.
const sdk = process.env.SCOUT_PI_SDK_ROOT;
const enabled = { skip: !sdk && 'Requires existing Pi SDK' };
const declared = context => {
  const names = new Set();
  for (const message of context.messages) {
    for (const tool of message.toolsAdded ?? []) names.add(tool.name);
    for (const tool of message.toolsRemoved ?? []) names.delete(typeof tool === 'string' ? tool : tool.name);
  }
  return names;
};
const scoutDeclared = context => [...declared(context)].filter(name => SCOUT_TOOL_NAMES.includes(name)).sort();

async function start(t, script = () => undefined, env = {}) {
  const root = await mkdtemp(join(tmpdir(), 'scout-activation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const keys = ['PI_SCOUT_BRIEFS', 'PI_SCOUT_CATALOG', 'PI_SCOUT_WEB_PROFILE', 'PI_SCOUT_EAGER_TOOLS', 'PI_SCOUT_DEFER_TOOLS', 'PI_CODING_AGENT_DIR'];
  const before = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  t.after(() => { for (const [key, value] of Object.entries(before)) value === undefined ? delete process.env[key] : process.env[key] = value; });
  for (const key of keys) delete process.env[key];
  Object.assign(process.env, { PI_SCOUT_BRIEFS: join(root, 'briefs'), PI_CODING_AGENT_DIR: join(root, 'agent') }, env);
  const pi = await import(pathToFileURL(resolve(sdk, 'dist/index.js')).href);
  const { createAssistantMessageEventStream } = await import(pathToFileURL(resolve(sdk, '../pi-ai/dist/index.js')).href);
  const settingsManager = pi.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: 'off',
    enableAnalytics: false, enableInstallTelemetry: false, packages: [], extensions: [], skills: [], prompts: [], themes: [] });
  const resourceLoader = new pi.DefaultResourceLoader({ cwd: root, agentDir: join(root, 'agent'), settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    disabledBuiltinExtensions: ['mcp', 'codemode', 'tool_search'],
    additionalExtensionPaths: ['extension/index.ts', 'extension/worker.ts', 'extension/briefs.ts'].map(file => join(product, file)) });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const requests = [];
  const modelRuntime = await pi.ModelRuntime.create({ authPath: join(root, 'agent', 'auth.json'), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  modelRuntime.registerProvider('fixture', { baseUrl: 'http://fixture.invalid', api: 'fixture-api', apiKey: 'fixture-only',
    models: [{ id: 'model', name: 'Fixture', reasoning: false, input: ['text'], contextWindow: 100000, maxTokens: 1000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple(model, context) {
      requests.push(structuredClone(context));
      const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
      const call = script(requests.length - 1, context);
      const message = { role: 'assistant', api: model.api, provider: model.provider, model: model.id, usage, timestamp: Date.now(),
        ...(call ? { content: [{ type: 'toolCall', id: `call-${requests.length}`, ...call }], stopReason: 'toolUse' }
          : { content: [{ type: 'text', text: 'ok' }], stopReason: 'stop' }) };
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => { stream.push({ type: 'start', partial: message }); stream.push({ type: 'done', reason: message.stopReason, message }); stream.end(); });
      return stream;
    } });
  const { session } = await pi.createAgentSession({ cwd: root, agentDir: join(root, 'agent'), modelRuntime,
    model: modelRuntime.getModel('fixture', 'model'), thinkingLevel: 'off', resourceLoader, settingsManager,
    sessionManager: pi.SessionManager.inMemory(root) });
  await session.bindExtensions({});
  t.after(() => session.dispose());
  return { session, requests };
}

test('an ordinary coding turn declares no Scout tool, yet Scout stays callable for Daddy\'s parent-run proxy', enabled, async t => {
  const { session, requests } = await start(t);
  await session.prompt(coding);
  assert.equal(requests.length, 1);
  assert.deepEqual(scoutDeclared(requests[0]), [], 'Scout tools must not be declared on an ordinary first turn');
  assert.ok(declared(requests[0]).has('read'), 'the reconstruction sees the declared built-in tools');
  // Daddy's parent-run route (and codemode/tool_search) reach deferred tools through ctx.executeTool.
  const callable = session.getCallableToolNames();
  for (const name of ['scout_research', 'scout_brief_read']) assert.ok(callable.includes(name), name);
  const exposure = Object.fromEntries(session.getAllTools().map(tool => [tool.name, tool.exposure]));
  for (const name of SCOUT_TOOL_NAMES) assert.equal(exposure[name], 'deferred', name);
});

test('a research request declares Scout tools on its first request and they remain for later turns', enabled, async t => {
  const { session, requests } = await start(t);
  await session.prompt('Use Scout to research the current Node.js LTS policy.');
  assert.deepEqual(scoutDeclared(requests[0]), ['research_brief', 'scout_brief_read', 'scout_research']);
  await session.prompt(coding);
  assert.deepEqual(scoutDeclared(requests.at(-1)), ['research_brief', 'scout_brief_read', 'scout_research']);
});

test('reading the research skill mid-turn declares Scout tools from the next model request', enabled, async t => {
  const path = join(product, 'research', 'SKILL.md');
  const { session, requests } = await start(t, index => index === 0 ? { name: 'read', arguments: { path } } : undefined);
  await session.prompt(coding);
  assert.equal(requests.length, 2);
  assert.deepEqual(scoutDeclared(requests[0]), []);
  assert.deepEqual(scoutDeclared(requests[1]), ['research_brief', 'scout_brief_read', 'scout_research']);
});

test('configured local sources add their tools on research; eager and defer switches are honored', enabled, async t => {
  const catalog = join(tmpdir(), 'scout-activation-unused-catalog.json'); // never read: activation does not open it
  const local = await start(t, undefined, { PI_SCOUT_CATALOG: catalog });
  await local.session.prompt(coding);
  assert.deepEqual(scoutDeclared(local.requests[0]), []);
  await local.session.prompt('Check the catalog for the documented upload limit.');
  assert.deepEqual(scoutDeclared(local.requests.at(-1)), [...SCOUT_TOOL_NAMES].sort());
  const eager = await start(t, undefined, { PI_SCOUT_EAGER_TOOLS: '1' });
  await eager.session.prompt(coding);
  assert.deepEqual(scoutDeclared(eager.requests[0]), ['research_brief', 'scout_brief_read', 'scout_research']);
  const off = await start(t, undefined, { PI_SCOUT_DEFER_TOOLS: '1' });
  await off.session.prompt('Use Scout to research the current Node.js LTS policy.');
  assert.deepEqual(scoutDeclared(off.requests[0]), []);
});
