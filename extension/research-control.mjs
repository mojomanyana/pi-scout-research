// Local to one loaded Scout extension. Never share a result across branches or model destinations.
import { createHash } from 'node:crypto';
import { createUsageTracker } from '../lib/worker-usage.mjs';

const defaults = { searches: 4, calls: 12, tokens: 120000 };
export function researchLimits(env) {
  return Object.fromEntries(Object.entries(defaults).map(([name, fallback]) => {
    const key = 'PI_SCOUT_MAX_' + name.toUpperCase();
    const value = env[key];
    if (value === undefined) return [name, fallback];
    if (!/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value)))
      throw Error(key + ' must be a nonnegative integer.');
    return [name, Number(value)];
  }));
}

function requestKey(ctx, owner) {
  const last = ctx.sessionManager.getBranch?.().findLast(e => e.type === 'message' && e.message?.role === 'user');
  // A direct SDK invocation with no user entry has no preceding turn to bill.
  if (!last) return undefined;
  return JSON.stringify([owner.generation, owner.sessionId, ctx.cwd, last.id ?? last.timestamp]);
}
export function researchQueue() {
  let busy = false, state;
  const queue = [];
  function release() {
    const next = queue.shift();
    if (!next) { busy = false; return; }
    next.ready();
  }
  function acquire(signal) {
    signal?.throwIfAborted();
    if (!busy) { busy = true; return Promise.resolve(); }
    if (queue.length >= 16) throw Error('Scout queue full. Wait for current findings before asking a new question.');
    return new Promise((resolve, reject) => {
      const ticket = { ready() { signal?.removeEventListener('abort', cancel); resolve(); } };
      const cancel = () => {
        const index = queue.indexOf(ticket);
        if (index >= 0) { queue.splice(index, 1); reject(signal.reason); }
      };
      queue.push(ticket);
      signal?.addEventListener('abort', cancel, { once: true });
    });
  }
  return async function run({ ctx, owner, args, signal, update, env = process.env }, execute) {
    const key = requestKey(ctx, owner);
    const modelKey = () => JSON.stringify([ctx.model?.provider, ctx.model?.id, ctx.model?.api, ctx.model?.baseUrl]);
    const model = modelKey();
    if (busy) update?.({ content: [{ type: 'text', text: 'Scout queued behind the active search.' }], details: { stage: 'queued' } });
    await acquire(signal);
    try {
      signal?.throwIfAborted();
      if (!owner.current() || requestKey(ctx, owner) !== key || model !== modelKey())
        throw Error('Scout request changed while queued. Review the active question.');
      if (key === undefined || key !== state?.key) state = { key, searches: 0, calls: 0, tokens: 0, seen: new Set() };
      const limits = researchLimits(env);
      const meter = providerMeter(state, limits);
      const fingerprint = createHash('sha256').update(JSON.stringify([args.question, args.scope, args.sourceUrls ?? []])).digest('hex');
      const stop = name => ({
        content: [{ type: 'text', text: name === 'duplicate'
          ? 'This exact Scout search already returned evidence for this request. Reuse the earlier brief and its gaps. No new search started.'
          : 'Scout request limit reached (' + name + '). Use existing evidence, state remaining uncertainty and stop research until the user requests more.' }],
        details: { workerStarted: false, stopped: name }
      });
      if (state.seen.has(fingerprint)) return meter.finish(stop('duplicate'));
      const hit = state.searches >= limits.searches ? 'searches' : meter.limit();
      if (hit) return meter.finish(stop(hit));
      state.searches++;
      const result = await execute(meter);
      if (result.details?.briefReference && !result.details?.outputWithheld) state.seen.add(fingerprint);
      return meter.finish(result);
    } finally { release(); }
  };
}

// Only usage observed at the provider boundary counts. Worker totals describe the same requests.
export function providerMeter(state, limits) {
  const tracker = createUsageTracker();
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  let priced = 0, stopped;
  function limit() {
    if (state.calls >= limits.calls) return 'calls';
    if (state.tokens >= limits.tokens) return 'tokens';
  }
  function observe(usage) {
    const total = usage?.cost?.total;
    if (Number.isFinite(total) && (total > 0 || (total === 0 && usage.cost.totalFromProvider === true))
        && Number.isFinite(cost.total + total)) {
      priced++;
      for (const k of Object.keys(cost)) {
        const n = usage.cost[k];
        if (Number.isFinite(n) && n >= 0 && Number.isFinite(cost[k] + n)) cost[k] += n;
      }
    }
    if (Number.isSafeInteger(usage?.totalTokens) && usage.totalTokens >= 0) state.tokens += usage.totalTokens;
  }
  return {
    limit,
    get stopped() { return stopped; },
    snapshot: tracker.snapshot,
    async invoke(start) {
      if (limit()) {
        stopped = limit();
        throw Error('Scout request limit reached: ' + stopped);
      }
      state.calls++;
      const settle = tracker.start();
      let response;
      try { response = await start(); return response; }
      finally { settle(response); observe(response?.usage); }
    },
    finish(result) {
      const snapshot = tracker.snapshot();
      const missing = snapshot.calls.started - priced;
      const counted = snapshot.calls.started > 0;
      const budget = { searches: state.searches, calls: state.calls, tokens: state.tokens, limits };
      const details = { ...result.details, researchBudget: budget, scoutUsage: { ...snapshot, unpricedCalls: missing } };
      const extra = [];
      if (stopped) {
        details.stopped = stopped;
        extra.push('Scout request limit reached (' + stopped + '). Stop research. Report existing findings and unresolved questions.');
      }
      if (counted && !details.outputWithheld) {
        extra.push('Scout so far this request: ' + budget.searches + '/' + limits.searches + ' searches, ' +
          budget.calls + '/' + limits.calls + ' calls, ' + budget.tokens + '/' + limits.tokens + ' reported tokens including cache.');
      }
      const content = extra.length ? [...result.content, { type: 'text', text: extra.join('\n') }] : result.content;
      return { ...result, details, content, ...(counted ? { usage: { ...snapshot.tokens, cost: {
        ...cost, ...(priced === snapshot.calls.started && cost.total === 0 ? { totalFromProvider: true } : {}) } } } : {}) };
    },
  };
}
