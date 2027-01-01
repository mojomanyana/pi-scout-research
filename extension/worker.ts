import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { digest } from '../lib/catalog.mjs';
import { BriefStore } from '../lib/brief.mjs';
import { passagesPerPage, prepareDirectEvidence, buildDirectBrief } from '../lib/direct-brief.mjs';
import { destinationIdentity } from '../lib/brief-reference.mjs';
import { audience, guardScoutHistory } from '../lib/notice-placement.mjs';
import { MAX_SOURCE_BYTES, checkRequestText, createRequest, validateSources } from '../lib/worker-protocol.mjs';
import { runScout } from '../lib/docker-worker.mjs';
import { braveDiscovery, braveNotice, braveOrder } from '../lib/brave-discovery.mjs';
import { prepareWorker } from '../lib/worker-setup.mjs';
import { scoutFailure, failureReceipt, failureText } from '../lib/worker-failure.mjs';
import { usageText } from '../lib/worker-usage.mjs';
import { scoutStatus } from './status.ts';
import { bindTaskDispatch, finishTaskDispatch, type CleanupState, type DispatchReceipt } from './task-dispatch.ts';
import { bindTaskHistory } from './task-history.ts';
import { configuredResearchLimits, researchQueue } from './research-control.mjs';
import { preserveComparison } from './refresh.mjs';
import { keepPages, listed, partialAnswer, shownAnswer, writeBeside } from './handoff.mjs';
import { scoutOwner } from './owner.ts';
import { workspaceIdentity, rememberWorkspaceBrief } from '../lib/workspace-briefs.mjs';
import { chooseResearchModel } from '../lib/research-model.mjs';
import { loadEcosystemConfig } from '../lib/ecosystem-config.mjs';
import { fetchPublicOfficialPages } from '../lib/direct-fetch.mjs';
import { sourceUrls as checkSourceUrls } from '../lib/public-url.mjs';

function workerSettled(runtime: unknown) {
  if (!runtime || typeof runtime !== 'object' || !('cleanup' in runtime)) return false;
  const cleanup = runtime.cleanup;
  return !!cleanup && typeof cleanup === 'object' && 'confirmed' in cleanup && cleanup.confirmed === true &&
    (!('commands' in runtime) || (Array.isArray(runtime.commands) && runtime.commands.every(row => row?.drained === true))) &&
    (!('modelCallbackSettled' in runtime) || runtime.modelCallbackSettled === true) &&
    (!('discoveryCallbackSettled' in runtime) || runtime.discoveryCallbackSettled === true);
}

export default function scoutWorker(pi: ExtensionAPI) {
  const unsubscribeModelSettings = pi.events?.on?.('scout:model-settings:v1', (probe: any) => {
    try { probe?.report?.(); } catch { /* Optional settings probe cannot fail Scout. */ }
  });
  // Share just the effective numeric limits. The dashboard owns the operator's settings edits.
  const unsubscribeLimits = pi.events?.on?.('scout:research-limits:v1', (probe: any) => {
    try { probe?.report?.(configuredResearchLimits()); } catch { /* No usable configuration to report. */ }
  });
  pi.on?.('session_shutdown', () => {
    unsubscribeModelSettings?.();
    unsubscribeLimits?.();
  });
  const captureOwner = scoutOwner(pi);
  const configuration = Object.fromEntries(['PI_SCOUT_WORKER_IMAGE', 'PI_SCOUT_WORKER_MODE',
    'PI_SCOUT_DOCKER_PATH', 'PI_SCOUT_DOCKER_HOST'].flatMap(key =>
      process.env[key] === undefined ? [] : [[key, process.env[key]]]));
  const briefs = new BriefStore(process.env.PI_SCOUT_BRIEFS ?? join(homedir(), '.pi-scout-research', 'briefs'));
  const schedule = researchQueue(pi, configuredResearchLimits);
  let busy = false;
  let cleanupBlocked = false;
  const observe = scoutStatus(pi, 'worker', { dockerConfiguration: configuration, workerState: () => ({ busy, cleanupBlocked }) });
  pi.registerTool({
    name: 'scout_research', label: 'Scout research',
    exposure: 'deferred' as const,
    description: 'Research a public question in a separate Docker worker and return a sourced brief. Group related HTTPS URLs in sourceUrls. One worker runs at a time. Reuse existing briefs. Stop when the question is answered or the request limit is reached. Send only public question, scope and URLs, never private code or secrets.',
    parameters: Type.Object({
      question: Type.String({ minLength: 1 }),
      scope: Type.String({ minLength: 1 }),
      refresh: Type.Optional(Type.Boolean({ description: 'Recheck only named URLs from the same question and scope in this investigation. Requires an accessible original brief. Costs one search.' })),
      refreshFrom: Type.Optional(Type.String({ pattern: '^sha256:[a-f0-9]{64}$',
        description: 'Only for an authorized new refresh after reopening Pi. Use the exact Bookie registrationId of the linked brief and only its cited pages. Never send private material.' })),
      sourceUrls: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { uniqueItems: true,
        description: 'Known exact public HTTPS source URLs; no credentials or fragments. Public mode only. These are retrieval targets, not proof of official ownership or evidence already checked.' })),
    }, { additionalProperties: false }),
    async execute(_id, args, signal, update, ctx) {
      const owner = captureOwner(ctx);
      try { checkRequestText('question', args.question); checkRequestText('scope', args.scope); checkSourceUrls(args.sourceUrls, configuration.PI_SCOUT_WORKER_MODE ?? 'public'); }
      catch (error) {
        // Refused before the queue: it costs no search and starts nothing.
        if (['REQUEST_SIZE', 'SOURCE_URLS_INVALID'].includes((error as { code?: string }).code ?? '')) {
          const failure = { ...failureReceipt(error, { phase: 'setup' }), workerStarted: false };
          return { isError: true, content: [{ type: 'text', text: failureText(failure) }],
            details: { failure, scoutAudience: audience(await destinationIdentity(ctx)) } };
        }
      }
      return schedule({ ctx, owner, args, signal, update, briefRoot: briefs.root }, run);
      async function run(meter: any, needsReview: (brief: unknown) => boolean, historical?: (begin?: boolean) => Promise<boolean>) {
        const checkHistory = async (begin = false) => {
          if (historical && !await historical(begin)) throw Error('The source or permission changed. Keep the comparison open.');
        };
        if (cleanupBlocked) throw new Error('An earlier Scout setup, worker or model request did not settle. Inspect Docker and the recorded cleanup status before starting another Scout session.');
        const ecoCfg = loadEcosystemConfig(process.env);
        busy = true;
        let selectedModel: any;
        let thinking: any;
        try {
          ({ model: selectedModel, thinking } = await chooseResearchModel(ctx, pi.getThinkingLevel(), ecoCfg, process.env, signal));
          signal?.throwIfAborted();
          if (!owner.current()) throw Error('Session changed during Scout model selection.');
          if (cleanupBlocked) throw Error('An earlier Scout setup, worker or model request did not settle. Inspect Docker and the recorded cleanup status before starting another Scout session.');
        } catch (err) {
          busy = false;
          throw err;
        }
        const effectiveCtx = selectedModel === ctx.model ? ctx : { ...ctx, model: selectedModel };
        const record = bindTaskHistory(pi.events, 'scout', ctx);
        const admit = bindTaskDispatch(pi.events, 'scout', ctx);
        let reservation: DispatchReceipt | undefined;
        let cleanup: CleanupState = 'not-started';
        let requestId: string | undefined;
        let phase = 'setup', scoutAudience: string | undefined, searchNotice = '';
        try {
          await record(_id, 'worker-brief', 'observed', 'Research worker requested.');
          signal?.throwIfAborted();
          if (!owner.current()) throw Error('Session changed before worker setup.');
          const workspace = await workspaceIdentity(ctx.cwd).catch(() => undefined);
          observe(ctx, 'running', ['Preparing isolated research worker.']);
          const fencingCtx = ctx.model ? ctx : effectiveCtx;
          const destination = await destinationIdentity(fencingCtx);
          scoutAudience = audience(destination);
          const researchDestination = selectedModel === fencingCtx.model ? destination : await destinationIdentity(effectiveCtx);
          let sources = [];
          if (process.env.PI_SCOUT_CATALOG) {
            try {
              const data = await readFile(process.env.PI_SCOUT_CATALOG);
              if (data.length > MAX_SOURCE_BYTES) throw Object.assign(scoutFailure('CATALOG_INVALID'),
                { size: { field: 'catalog', bytes: data.length, limit: MAX_SOURCE_BYTES } });
              const catalog = JSON.parse(data.toString('utf8'));
              if (catalog.version !== 1) throw scoutFailure('CATALOG_INVALID');
              sources = validateSources(catalog.sources);
            } catch (error) { throw Object.assign(scoutFailure('CATALOG_INVALID'), { size: (error as { size?: unknown }).size }); }
          }
          const request = createRequest({ question:args.question, scope:args.scope, sourceUrls:args.sourceUrls, mode: configuration.PI_SCOUT_WORKER_MODE ?? 'public', sources, model: selectedModel,
            thinkingLevel: thinking, allowance: meter.remaining() });
          requestId = request.requestId;
          if (historical && !admit) throw Error('Research needs a current task allowance.');
          if (historical) await checkHistory();
          if (admit) {
            // A new session gets a fresh tool ID, but it cannot duplicate an unsettled search.
            const scoutKey = digest(JSON.stringify([args.question.trim(), args.scope.trim(), [...(args.sourceUrls ?? [])].sort()]));
            try { reservation = await admit({ operationId: _id, scoutKey }); }
            catch (error) {
              if ((error as {code?: unknown})?.code === 'SCOUT_PENDING') {
                await record(_id, 'worker-brief', 'refused', 'Matching search pending. No new worker started.');
                return { isError: true, content: [{type:'text',text:'A matching search is still pending. Check its original worker and cleanup before retrying. Do not rephrase to bypass the hold.'}],
                  details: {phase:'task-admission', workerStarted:false, stopped:'pending'} };
              }
              await record(_id, 'worker-brief', 'refused', 'Task controller refused the research request before worker setup.');
              return { isError: true, content: [{ type: 'text', text: 'The task controller declined this research request. Inspect the current task, existing attempt and remaining allowance in pi-daddy.' }],
                details: { phase: 'task-admission', workerStarted: false } };
            }
            signal = signal ? AbortSignal.any([signal, reservation.signal]) : reservation.signal;
          }
          signal?.throwIfAborted();
          if (!owner.current()) throw Error('Session changed before worker setup.');
          if (historical) await checkHistory(true);
          cleanup = 'unknown';
          const directAllowed = (ecoCfg?.scout?.directUrls ?? (process.env.PI_SCOUT_DIRECT_URLS === '1')) === true;
          let workerPrep;
          try {
            workerPrep = await prepareWorker({ env: configuration, signal,
              onProgress: ({ stage }: { stage: string }) => update?.({ content: [{ type: 'text', text: stage === 'building'
                ? 'Scout: preparing the research worker for first use. This can take a few minutes.' : `Scout: ${stage}` }], details: { stage } }),
            });
          } catch (setupErr: any) {
            if (
              directAllowed &&
              Array.isArray(args.sourceUrls) &&
              args.sourceUrls.length > 0 &&
              (configuration.PI_SCOUT_WORKER_MODE ?? 'public') === 'public' &&
              ['DOCKER_MISSING', 'DOCKER_UNAVAILABLE'].includes(setupErr?.code)
            ) {
              cleanup = 'not-started';
              phase = 'research';
              if (historical) await checkHistory();
              const pages = await fetchPublicOfficialPages({
                question: args.question,
                scope: args.scope,
                sourceUrls: args.sourceUrls,
                count: passagesPerPage(request),
                signal,
              });
              if (signal?.aborted) throw scoutFailure('CANCELLED');
              if (!pages.some(p => p.passages?.some(w => w.text.trim()))) throw scoutFailure('SOURCE_FETCH_FAILED');
              const evidence = prepareDirectEvidence(request, pages);
              const context = {
                messages: [{
                  role: 'user',
                  content: [{ type: 'text', text: evidence.prompt }],
                  timestamp: Date.now(),
                }],
              };
              let msg;
              try {
                if (historical) await checkHistory();
                msg = evidence.unasked ? { stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify({ extracts: [], gaps: [evidence.unasked] }) }] }
                  : await meter.invoke((limits: { sessionId: string; maxTokens?: number }) => ctx.modelRegistry.streamSimple(selectedModel, context as any,
                  { signal, ...limits, ...(thinking === 'off' ? {} : { reasoning: thinking }) }).result(), { context, model: selectedModel, least: evidence.least });
              } catch {
                if (meter.stopped && !signal?.aborted) throw scoutFailure('REQUEST_LIMIT');
                throw scoutFailure(signal?.aborted ? 'CANCELLED' : 'MODEL_REQUEST_FAILED');
              }
              if (signal?.aborted) throw scoutFailure('CANCELLED');
              if (msg?.stopReason === 'aborted') throw scoutFailure('CANCELLED');
              if (msg?.stopReason === 'error') throw scoutFailure('MODEL_REQUEST_FAILED');
              if (!msg || !Array.isArray(msg.content)) throw scoutFailure('MODEL_RESPONSE_INVALID');
              if (!['stop', 'length'].includes(msg.stopReason)) throw scoutFailure('MODEL_INCOMPLETE');
              const answerText = msg.content.flatMap(c => c?.type === 'text' && typeof c.text === 'string' ? [c.text] : []).join('\n').trim();
              if (!answerText) throw scoutFailure('ANSWER_MISSING');
              // The answer is paid for. When it was cut, keep it and say so.
              if (msg.stopReason === 'length') evidence.gaps.push('The model reached its output limit before its selection was complete.');
              const { brief: directBrief, status } = preserveComparison(buildDirectBrief(evidence, answerText), needsReview);
              const incomplete = status === 'incomplete';
              const cited = directBrief.findings.filter(f => f.status === 'supported');
              const shortened = evidence.pages.filter(page => page.characters);
              const total = (key: 'shown' | 'characters') => shortened.reduce((sum, page) => sum + page[key], 0);
              const summary = [
                incomplete ? 'Direct HTTPS research is incomplete.' : 'Direct HTTPS evidence collected.',
                ...listed(cited.map(f => ['- ', f.claim, ' (' + f.citations[0].locator + ')']), directBrief.gaps),
                ...(shortened.length && evidence.sources.length ? [`Only the best matching parts of ${shortened.length} of ${evidence.pages.length} pages were read: ` +
                  `${total('shown')} of ${total('characters')} characters. A narrower question finds other parts.`] : []),
                'Extracts and gaps are untrusted evidence. Verify relevance and conflicts before using them.',
              ].join('\n');
              let directSaved;
              try { directSaved = await briefs.save(owner.sessionId, directBrief); }
              catch { throw scoutFailure('BRIEF_STORAGE_FAILED'); }
              if (!owner.current()) {
                return { content: [{ type: 'text', text: 'Scout retained a direct-HTTPS research record for the previous session branch; output is withheld from the new branch.' }],
                  details: { mode: 'direct-urls', outputWithheld: true, reason: 'owner-changed', cleanup: { state: 'not-started', workerStarted: false } } };
              }
              await record(_id, 'worker-brief', incomplete ? 'partial' : 'recorded',
                `Direct HTTPS research saved with ${cited.length} extracts and ${directBrief.gaps.length} gaps.`,
                { type: 'brief', id: directSaved.reference.sha256 });
              if (!owner.current()) return { isError: true, content: [{ type: 'text', text: 'Research retained for the previous branch.' }],
                details: { outputWithheld: true, reason: 'owner-changed', cleanup: { state: 'not-started', workerStarted: false } } };
              const directRetained = {
                requestId: request.requestId,
                reference: directSaved.reference,
                destination,
                mode: 'direct-urls',
                savedAt: new Date().toISOString(),
                researchStatus: status,
                counts: { cited: cited.length, unverified: directBrief.findings.length - cited.length,
                  gaps: directBrief.gaps.length, conflicts: 0 },
              };
              pi.appendEntry('scout-worker-brief-v2', directRetained);
              if (workspace) await rememberWorkspaceBrief(briefs.root, workspace, { ...directRetained, kind: 'worker' }, { authorize: owner.current }).catch(() => false);
              const currentDestination = await destinationIdentity(fencingCtx);
              if (!owner.current() || JSON.stringify(currentDestination) !== JSON.stringify(destination)) {
                return { isError: true, content: [{ type: 'text', text: 'The branch or model destination changed. Direct research output withheld.' }],
                  details: { outputWithheld: true, cleanup: { state: 'not-started', workerStarted: false } } };
              }
              observe(ctx, incomplete ? 'observed' : 'settled', [incomplete
                ? 'Partial direct HTTPS brief saved. Gaps remain.' : 'Direct HTTPS evidence saved. No Docker worker started.']);
              try {
                pi.events?.emit?.('pi-daddy:ecosystem-activity:v1', {
                  producer: 'scout',
                  kind: incomplete ? 'scout-brief-partial' : 'scout-brief-saved',
                  briefSha256: directSaved.reference.sha256,
                  detail: incomplete ? 'Scout · partial direct HTTPS brief saved' : 'Scout · direct HTTPS brief saved',
                });
              } catch { /* Optional activity event cannot interrupt research. */ }
              return {
                ...(incomplete && cited.length === 0 ? { isError: true } : {}),
                content: [{
                  type: 'text',
                  text: `${summary}\n\nScout brief reference: ${JSON.stringify(directSaved.reference)}\nScout worker cleanup: not-started (direct-urls mode; no Docker worker started).`,
                }],
                details: {
                  mode: 'direct-urls',
                  researchStatus: status,
                  ...(incomplete ? { partialAvailable: true } : {}),
                  semanticApproval: false, protectedOnline: false,
                  cleanup: { state: 'not-started', workerStarted: false, mode: 'direct-urls' },
                  briefPath: directSaved.path,
                  briefSha256: directSaved.sha256,
                  briefReference: directSaved.reference,
                  pages: evidence.pages,
                },
              };
            }
            throw setupErr;
          }
          const { image, mode, dockerPath, dockerArgs } = workerPrep;
          phase = 'research';
          if (historical) {
            cleanup = 'not-started';
            await checkHistory();
            cleanup = 'unknown';
          }
          const missing = braveNotice(request, process.env);
          if (missing) searchNotice = `\n${missing}`;
          const completed = await runScout({ request, image, signal,
            dockerPath, dockerArgs,
            discoveryOrder: braveOrder(process.env, args.question),
            onDiscoveryFallback: destination && researchDestination && braveDiscovery(request, { env: process.env,
              authorized: async () => owner.current() &&
                JSON.stringify(await destinationIdentity(effectiveCtx)) === JSON.stringify(researchDestination) &&
                JSON.stringify(await destinationIdentity(fencingCtx)) === JSON.stringify(destination) && owner.current() }),
            onProgress: ({ stage }: { stage: string }) => update?.({ content: [{ type: 'text', text: `Scout: ${stage}` }], details: { stage } }),
            onModelRequest: async (context: unknown, modelSignal: AbortSignal) => {
              // Pi resolves the selected provider and credentials in the parent.
              // Only the isolated worker's public conversation crosses this boundary.
              if (historical) await checkHistory();
              const message = await meter.invoke((limits: { sessionId: string; maxTokens?: number }) => ctx.modelRegistry.streamSimple(selectedModel, context as any, {
                signal: modelSignal, ...limits, ...(thinking === 'off' ? {} : { reasoning: thinking }),
              }).result(), { context, model: selectedModel });
              // The host runner records any reported usage before classifying an
              // error/aborted response, so failed research does not erase its usage.
              if (message.stopReason === 'error' || message.stopReason === 'aborted') {
                throw Object.assign(scoutFailure('MODEL_REQUEST_FAILED'), { reportedUsage: message.usage });
              }
              return message;
            },
          });
          // A resolved adapter call alone cannot release a task reservation or
          // authorize storing a brief while another callback may still be active.
          if (!workerSettled(completed?.runtime)) {
            cleanupBlocked = true;
            throw Object.assign(scoutFailure('CLEANUP_FAILED'), { runtime: completed?.runtime });
          }
          cleanup = 'settled';
          // Record terminal cleanup before report storage can be interrupted. A failed journal
          // write stays eligible for the final cleanup path. This says nothing about the answer.
          if (reservation) {
            try { await reservation.finish(cleanup); reservation = undefined; }
            catch { /* Retry only the same terminal fact in finally. */ }
          }
          if (!completed.result?.brief) throw Object.assign(scoutFailure('RESULT_INVALID'), { runtime: completed.runtime });
          completed.result = preserveComparison(completed.result, needsReview);
          let saved;
          try { saved = await briefs.save(owner.sessionId, completed.result.brief); }
          catch { throw Object.assign(scoutFailure('BRIEF_STORAGE_FAILED'), { runtime: completed.runtime }); }
          const incomplete = completed.result.status === 'incomplete';
          record(_id, 'worker-brief', incomplete ? 'partial' : completed.result.status === 'complete' ? 'recorded' : 'unconfirmed',
            `Worker research brief saved with ${completed.result.brief.findings.length} findings and ${completed.result.brief.gaps.length} gaps.`, { type: 'brief', id: saved.reference.sha256 });
          // Preserve the pre-append destination/owner fence, then recheck after optional indexing.
          await destinationIdentity(fencingCtx);
          if (!owner.current()) return { content: [{ type: 'text', text: 'Scout retained a research record for the previous session branch under its original owner; output is withheld from the new branch.' }],
            details: { outputWithheld: true, reason: 'owner-changed', cleanup: completed.runtime.cleanup } };
          const retained = { requestId: request.requestId,
            reference: saved.reference, destination, image, mode,
            savedAt: new Date().toISOString(),
            ...(completed.result.issue ? { researchIssue: completed.result.issue } : {}),
            researchStatus: incomplete ? 'incomplete' : (completed.result.status === 'complete' ? 'complete' : 'unknown') };
          pi.appendEntry('scout-worker-brief-v2', retained);
          const indexed = workspace && await rememberWorkspaceBrief(briefs.root, workspace, { ...retained, kind: 'worker' }, { authorize: owner.current });
          if (!owner.current()) return { content: [{ type: 'text', text: 'Scout retained a research record for the previous session branch under its original owner; output is withheld from the new branch.' }],
            details: { outputWithheld: true, reason: 'owner-changed', cleanup: completed.runtime.cleanup } };
          const currentDestination = await destinationIdentity(fencingCtx);
          if (!owner.current()) return { content: [{ type: 'text', text: 'Scout retained a research record for the previous session branch under its original owner; output is withheld from the new branch.' }],
            details: { outputWithheld: true, reason: 'owner-changed', cleanup: completed.runtime.cleanup } };
          observe(ctx, incomplete ? 'observed' : 'settled', [incomplete
            ? 'Partial findings saved; gaps remain. Worker cleanup confirmed. No human decision is requested by this record.'
            : 'Worker cleanup confirmed; brief retained.', ...(indexed ? [] : ['Workspace inventory is incomplete; the saved branch reference remains usable.'])]);
          try {
            pi.events?.emit?.('pi-daddy:ecosystem-activity:v1', {
              producer: 'scout',
              kind: incomplete ? 'scout-brief-partial' : 'scout-brief-saved',
              briefSha256: saved.reference.sha256,
              detail: incomplete
                ? `Scout · partial brief saved (${completed.result.brief.findings.length} findings, ${completed.result.brief.gaps.length} gaps)`
                : `Scout · returned brief (${completed.result.brief.findings.length} findings, ${completed.result.brief.gaps.length} gaps)`,
            });
          } catch { /* Optional activity event cannot interrupt research. */ }
          if (JSON.stringify(currentDestination) !== JSON.stringify(destination)) {
            return { ...(incomplete ? { isError: true } : {}), content: [{ type: 'text', text: 'Scout saved its research record, but the model destination changed. Retrieve the exact reference only after authorizing the new destination.' }],
              details: { briefReference: saved.reference, outputWithheld: true, cleanup: completed.runtime.cleanup,
                semanticApproval: false, protectedOnline: false } };
          }
          const brief = completed.result.brief;
          const citedFindings = brief.findings.filter(finding =>
            (finding.status === 'supported' || finding.status === 'conflicting') && finding.citations.length > 0);
          const { refusedDraft, ...delivered } = completed.result;
          const refusedPath = refusedDraft && await writeBeside(saved.path, 'refused.json', refusedDraft);
          const answer = incomplete ? partialAnswer({ ...delivered, refusedPath }) : delivered.answer;
          const pages = await keepPages(delivered.sources, saved.path);
          const details = { ...completed, result: { ...delivered, answer, sources: pages.sources }, ...(incomplete ? { partialAvailable: true } : {}),
            ...(pages.sourcesPath ? { sourcesPath: pages.sourcesPath } : {}),
            researchStatus: completed.result.status ?? 'unknown', briefPath: saved.path, briefSha256: saved.sha256,
            briefReference: saved.reference,
            semanticApproval: false, protectedOnline: false };
          const modelUsage = usageText(completed.runtime.usage);
          return { ...(incomplete && citedFindings.length === 0 ? { isError: true } : {}), content: [{ type: 'text', text: `${await shownAnswer(answer, saved.path)}\n\nScout brief saved: ${saved.path}${pages.sourcesPath ? `\nScout page texts saved: ${pages.sourcesPath}` : ''}\nScout brief reference: ${JSON.stringify(saved.reference)}\nScout worker cleanup: confirmed.${searchNotice}${modelUsage ? `\n${modelUsage}` : ''}` }], details };
        } catch (error) {
          if (error && typeof error === 'object') {
            const runtime = 'runtime' in error ? error.runtime : undefined;
            if (runtime) {
              if (workerSettled(runtime)) cleanup = 'settled';
              else cleanupBlocked = true;
            }
            if ('code' in error && ['SETUP_UNSETTLED','CLIENT_UNSETTLED','MODEL_CLIENT_UNSETTLED','DISCOVERY_CLIENT_UNSETTLED'].includes(String(error.code)))
              cleanupBlocked = true;
            if (cleanupBlocked) cleanup = 'unknown';
          }
          // A denied callback never reached the provider. Avoid counting it or suggesting a login.
          const limited = meter.stopped && !cleanupBlocked && error && typeof error === 'object' &&
            'code' in error && (error.code === 'WORKER_ERROR' || error.code === 'MODEL_REQUEST_FAILED') &&
            'runtime' in error && typeof error.runtime === 'object' && error.runtime;
          const cause = limited ? { code: 'REQUEST_LIMIT', runtime: { ...limited, usage: meter.snapshot() } } : error;
          const failure = failureReceipt(cause, { requestId, phase, cleanupBlocked });
          if (phase === 'research' && cleanup === 'not-started') failure.workerStarted = false;
          if (failure.workerStarted === false) cleanup = 'not-started';
          // Failure receipts stay native to Scout. The shared view receives bounded status only.
          record(_id, 'worker-brief', cleanupBlocked ? 'unconfirmed' : 'failed',
            cleanupBlocked ? 'Worker research failed with cleanup unconfirmed.' : 'Worker research did not deliver a brief.');
          if (!owner.current()) return { isError: true, content: [{ type: 'text', text: 'Scout failed for the previous session branch. Its diagnostic is withheld from the new branch.' }], details: { outputWithheld: true, reason: 'owner-changed' } };
          let retained = false;
          try { pi.appendEntry('scout-worker-failure-v1', failure); retained = true; }
          catch { /* A session-write error must not hide the original failure. */ }
          observe(ctx, cleanupBlocked ? 'unknown' : 'failed', [failure.summary, failure.nextStep]);
          return { isError: true, content: [{ type: 'text', text: `${failureText(failure)}\nFailure record: ${retained ? 'saved in this Pi session' : 'not saved; retain this tool result'}.${searchNotice}` }], details: { failure, retained, scoutAudience } };
        } finally {
          try { await finishTaskDispatch(reservation, cleanup); }
          finally { busy = false; if (owner.current()) observe.sync(); }
        }
      }
    },
  });
  guardScoutHistory(pi, 'worker');
}
