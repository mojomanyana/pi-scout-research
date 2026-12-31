// Local to one loaded Scout extension. Never share a result across branches or model destinations.
import { checkedBrief, linkedBrief, compareSources, currentPair } from './refresh.mjs';
import { randomUUID } from 'node:crypto';
import { briefOutcome } from '../lib/brief.mjs';
import { digest } from '../lib/catalog.mjs';
import { stoppedNotice } from '../lib/notice-placement.mjs';
import { createUsageTracker } from '../lib/worker-usage.mjs';
import { readScoutConfig } from '../lib/ecosystem-config.mjs';

const defaults = { searches: 8, calls: 24, tokens: 240000 };
export function researchLimits(env, saved = {}) {
  return Object.fromEntries(Object.entries(defaults).map(([name, fallback]) => {
    const setting = 'max' + name[0].toUpperCase() + name.slice(1);
    if (Object.hasOwn(saved, setting)) {
      const value = saved[setting];
      if (!Number.isSafeInteger(value) || value < 0)
        throw Error('Expected a nonnegative whole number for scout.' + setting + ' in ecosystem.json.');
      return [name, value];
    }
    const key = 'PI_SCOUT_MAX_' + name.toUpperCase();
    const value = env[key];
    if (value === undefined) return [name, fallback];
    if (!/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value)))
      throw Error(key + ' must be a nonnegative integer.');
    return [name, Number(value)];
  }));
}

export function configuredResearchLimits(env = process.env) {
  return researchLimits(env, readScoutConfig(env).scout);
}

function requestKey(ctx, owner) {
  const last = ctx.sessionManager.getBranch?.().findLast(e => e.type === 'message' && e.message?.role === 'user');
  // A direct SDK invocation with no user entry has no preceding turn to bill.
  if (!last) return undefined;
  return JSON.stringify([owner.generation, owner.sessionId, ctx.cwd, last.id ?? last.timestamp]);
}
// The latest user entry is a cancellation fence. It is not a new allowance
// when Pi delivers steering before the current agent has settled.
export function researchQueue(pi, readLimits = researchLimits) {
  let busy = false, state, active;
  pi?.on?.('agent_start', () => { active ??= {}; });
  pi?.on?.('agent_settled', () => { active = undefined; });
  pi?.on?.('session_shutdown', () => { active = undefined; state = undefined; });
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
  return async function run({ ctx, owner, args, signal, update, briefRoot, env = process.env }, execute) {
    const key = requestKey(ctx, owner);
    const run = active;
    const scope = JSON.stringify([owner.generation, owner.sessionId, ctx.cwd]);
    if (run && key && scope !== run.scope) {
      run.scope = scope;
      run.first = key;
    }
    const allowance = key && run ? run.first : key;
    const modelKey = () => JSON.stringify([ctx.model?.provider, ctx.model?.id, ctx.model?.api, ctx.model?.baseUrl]);
    const model = modelKey();
    if (busy) update?.({ content: [{ type: 'text', text: 'Scout queued behind the active search.' }], details: { stage: 'queued' } });
    await acquire(signal);
    try {
      signal?.throwIfAborted();
      const current = () => owner.current() && run === active && requestKey(ctx, owner) === key && model === modelKey();
      if (!current())
        throw Error('Scout request changed while queued. Review the active question.');
      // Capture one policy per investigation. Queues and steering share its original allowance.
      if (allowance === undefined || allowance !== state?.key)
        state = { key: allowance, limits: readLimits(env), searches: 0, calls: 0, tokens: 0, seen: new Map() };
      const window = state;
      const limits = window.limits;
      const meter = providerMeter(state, limits);
      const family = digest(JSON.stringify([model, args.question, args.scope]));
      const targets = (args.sourceUrls ?? []).map(url => digest(url));
      const fingerprint = digest(JSON.stringify([family, targets]));
      const stop = reason => meter.finish({
        content: [{ type: 'text', text: stoppedNotice(reason) }], details: { workerStarted: false, stopped: reason }
      });
      const unavailable = () => stop('unavailable');
      const retired = row => targets.some(t => row.retired?.has(t));
      let prior = window.seen.get(fingerprint), needsReview = () => false;
      const historic = args.refreshFrom != null;
      let linked;
      if (historic) {
        if (args.refresh !== true || !targets.length || !key) return unavailable();
        // Do not use an old report to bypass a newer check or repeat a paid attempt.
        if (targets.some(t => window.rechecked?.has(family + t)) || [...window.seen.values()].some(
          row => row.family === family && targets.some(t => row.targets.includes(t)))) return stop('superseded');
        linked = await linkedBrief(pi, ctx, args, () => current() && !signal?.aborted && state === window);
        if (!linked || !current() || signal?.aborted) return unavailable();
        // This compares citations only. It cannot resolve the original decision.
        needsReview = () => true;
      } else if (args.refresh) {
        if (!targets.length) return unavailable();
        if (!prior) {
          const matches = [...window.seen.values()].filter(row => row.family === family && !retired(row) &&
            targets.every(t => row.targets.includes(t)));
          if (matches.length !== 1) return unavailable();
          [prior] = matches;
        }
      }
      if (!historic && prior) {
        if (retired(prior)) return stop('superseded');
        const checked = await checkedBrief(briefRoot, prior.reference, ctx, current);
        signal?.throwIfAborted();
        if (!current()) throw Error('Scout request changed while checking prior evidence.');
        if (!checked || checked.body?.question !== args.question || checked.body?.scope !== args.scope) return unavailable();
        if (!args.refresh) return meter.finish({
          content: [{ type: 'text', text: 'Reuse this verified reference with scout_brief_read. Prior coverage: ' +
            prior.status + '. Recheck freshness, citations and gaps. No new search or approval.\n' + JSON.stringify(checked.reference) }],
          details: { workerStarted: false, stopped: 'duplicate', reusedReference: checked.reference,
            reusedStatus: prior.status, semanticApproval: false },
        });
        if (!Array.isArray(checked.body.gaps) || !Array.isArray(checked.body.findings)) return unavailable();
        const open = targets.length !== prior.targets.length || prior.status !== 'complete'
          || briefOutcome(checked.body) !== 'complete';
        // Decide before saving. A later notice cannot retract a complete entry from history.
        needsReview = brief => open ||
          compareSources(args, checked.body, brief)?.unchanged.length !== checked.body.findings.length;
      }
      const hit = state.searches >= limits.searches ? 'searches' : meter.limit();
      if (hit) return stop(hit);
      state.searches++;
      if (linked) for (const target of targets) (window.rechecked ??= new Set()).add(family + target);
      if (args.refresh) {
        for (const row of window.seen.values())
          for (const target of targets)
            if (row.targets.includes(target)) (row.retired ??= new Set()).add(target);
      }
      const result = await execute(meter, needsReview, linked?.check);
      if (result.details?.briefReference && !result.details?.outputWithheld) {
        const withheld = () => meter.finish({ isError: true,
          content: [{type:'text', text:'The evidence or permissions changed. Keep the comparison open.'}],
          details: { outputWithheld: true, researchStatus: 'incomplete' } });
        if (!current() || signal?.aborted || state !== window) return withheld();
        const status = ['complete', 'incomplete'].includes(result.details.researchStatus) ? result.details.researchStatus : 'unknown';
        const reference = structuredClone(result.details.briefReference);
        if (args.refresh) {
          const before = linked ?? await checkedBrief(briefRoot, prior.reference, ctx, current);
          const after = await checkedBrief(briefRoot, reference, ctx, current);
          if ((linked && (!await linked.check() || status !== 'incomplete')) ||
              !current() || signal?.aborted || !currentPair(ctx, before, after)) return withheld();
          const diff = compareSources(args, before.body, after.body);
          if (!diff) return withheld();
          result.details.refresh = diff;
          result.content.push({type:'text',text:'Earlier findings by exact citation. Review changed, unavailable or partly unchecked evidence. ' + JSON.stringify(diff)});
        }
        window.seen.set(fingerprint, { reference, status, family, targets });
      }
      return meter.finish(result);
    } finally { release(); }
  };
}

// The host sees the whole public context, including any reconstructed deltas.
// Reserve a conservative estimate and room for a useful answer before dispatch.
// Never remove evidence to squeeze a request into the remaining allowance.
function planRequest({ context, model, least = 0 }, remaining) {
  const bytes = Buffer.byteLength(JSON.stringify(context), 'utf8');
  const input = Math.ceil(bytes / 3) + 256;
  const maximum = Number.isSafeInteger(model?.maxTokens) && model.maxTokens > 0 ? model.maxTokens : 8192;
  const required = Math.max(least, input + Math.min(maximum, 8192));
  return { input, maximum, required, remaining, available: remaining - input };
}

// Only usage observed at the provider boundary counts. Worker totals describe the same requests.
export function providerMeter(state, limits) {
  const tracker = createUsageTracker();
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  const cacheId = randomUUID(); // isolated worker prefix, never the parent Pi identifier
  let priced = 0, billed = 0, stopped, preflight;
  const remaining = () => Math.max(0, limits.tokens - state.tokens - (state.unmeasuredReserve ?? 0) - (state.inFlight ?? 0));
  function limit() {
    if (state.calls >= limits.calls) return 'calls';
    if (state.preflightBlocked || !remaining()) return 'tokens';
  }
  // The code tells the worker that no further call is possible, so that it hands over what it has.
  const reached = () => Object.assign(Error('Scout request limit reached: ' + stopped), { code: 'REQUEST_LIMIT' });
  function observe(usage, reserve) {
    const total = usage?.cost?.total;
    if (Number.isFinite(total) && (total > 0 || (total === 0 && usage.cost.totalFromProvider === true))
        && Number.isFinite(cost.total + total)) {
      priced++;
      if (usage.cost.totalFromProvider === true) billed++;
      for (const k of Object.keys(cost)) {
        const n = usage.cost[k];
        if (Number.isFinite(n) && n >= 0 && Number.isFinite(cost[k] + n)) cost[k] += n;
      }
    }
    if (Number.isSafeInteger(usage?.totalTokens) && usage.totalTokens >= 0 && Number.isSafeInteger(state.tokens + usage.totalTokens))
      state.tokens += usage.totalTokens;
    else if (reserve) state.unmeasuredReserve = (state.unmeasuredReserve ?? 0) + reserve;
  }
  return {
    limit,
    get stopped() { return stopped; },
    snapshot: tracker.snapshot,
    remaining: () => ({ calls: Math.max(0, limits.calls - state.calls), tokens: remaining() }),
    async invoke(start, request) {
      if (limit()) {
        stopped = limit();
        throw reached();
      }
      const options = { sessionId: cacheId };
      let reserve = 0;
      if (request) {
        const { input, maximum, required, remaining: left, available } =
          planRequest(request, remaining());
        if (required > left) {
          stopped = 'tokens';
          // A temporary reservation cannot exhaust the allowance for later, independent work.
          if (!state.inFlight) state.preflightBlocked = true;
          preflight = { required, remaining: left };
          throw reached();
        }
        if (available < maximum) options.maxTokens = available;
        reserve = input + Math.min(maximum, available);
        state.inFlight = (state.inFlight ?? 0) + reserve;
      }
      state.calls++;
      const settle = tracker.start();
      let response;
      try { response = await start(options); return response; }
      finally {
        if (reserve) state.inFlight -= reserve;
        settle(response);
        observe(response?.usage, reserve);
      }
    },
    finish(result) {
      const snapshot = tracker.snapshot();
      const missing = snapshot.calls.started - priced;
      const counted = snapshot.calls.started > 0;
      const budget = { searches: state.searches, calls: state.calls, tokens: state.tokens, limits: { ...limits },
        ...(preflight ? { preflight } : {}),
        ...(state.tokens > limits.tokens ? { overrun: state.tokens - limits.tokens } : {}),
        ...(state.unmeasuredReserve ? { unmeasuredReserve: state.unmeasuredReserve } : {}) };
      const details = { ...result.details, researchBudget: budget, scoutUsage: { ...snapshot, unpricedCalls: missing } };
      const extra = [];
      if (budget.overrun) extra.push('Reported tokens exceeded the allowance by ' + budget.overrun + '. Stop research.');
      if (budget.unmeasuredReserve) extra.push('Reserved for missing provider usage: ' + budget.unmeasuredReserve + ' tokens (estimate only).');
      if (preflight) extra.push('Next call needs an estimated ' + preflight.required + ' tokens including output room, with ' + preflight.remaining + ' remaining. No provider call started for that step.');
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
        ...cost, ...(billed === snapshot.calls.started ? { totalFromProvider: true } : {}) } } } : {}) };
    },
  };
}
