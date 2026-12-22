// Shared by native tests: a real Pi AgentSession with Scout's three extensions and a scripted,
// network-free provider. Requires SCOUT_PI_SDK_ROOT. Not a test file itself.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const product = fileURLToPath(new URL('../', import.meta.url));

// The tools declared to the model by one request, from Pi's own tool-change system messages.
export const declared = context => {
  const names = new Set();
  for (const message of context.messages) {
    for (const tool of message.toolsAdded ?? []) names.add(tool.name);
    for (const tool of message.toolsRemoved ?? []) names.delete(typeof tool === 'string' ? tool : tool.name);
  }
  return names;
};

// `script(index, context)` returns `{ name, arguments }` for a tool call, or nothing to end the run.
export async function start(t, script = () => undefined, env = {}) {
  const sdk = process.env.SCOUT_PI_SDK_ROOT;
  const root = await mkdtemp(join(tmpdir(), 'scout-session-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const keys = ['PI_SCOUT_BRIEFS', 'PI_SCOUT_CATALOG', 'PI_SCOUT_WEB_PROFILE', 'PI_SCOUT_EAGER_TOOLS', 'PI_SCOUT_DEFER_TOOLS', 'PI_CODING_AGENT_DIR'];
  const before = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  t.after(() => { for (const [key, value] of Object.entries(before)) value === undefined ? delete process.env[key] : process.env[key] = value; });
  for (const key of keys) delete process.env[key];
  Object.assign(process.env, { PI_SCOUT_BRIEFS: join(root, 'briefs'), PI_CODING_AGENT_DIR: join(root, 'agent') },
    typeof env === 'function' ? env(root) : env);
  const pi = await import(pathToFileURL(resolve(sdk, 'dist/index.js')).href);
  const nested = resolve(sdk, 'node_modules/@earendil-works/pi-ai/dist/index.js');
  const { createAssistantMessageEventStream } = await import(pathToFileURL(
    existsSync(nested) ? nested : resolve(sdk, '../pi-ai/dist/index.js')).href);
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
  return { root, session, requests };
}
