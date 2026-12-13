import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

// Pi reports new, resumed and forked sessions through session_start.
// Older hosts also emit dedicated switch/fork events. Keep only those two
// compatibility subscriptions outside the SDK's overloaded event map.
type SessionHandler = (event: unknown, ctx: ExtensionContext) => void;
export function onScoutSession(pi: ExtensionAPI, handler: SessionHandler) {
  pi.on('session_start', handler);
  pi.on('session_tree', handler);
  const legacy = pi as ExtensionAPI & {
    on(event: 'session_switch' | 'session_fork', callback: SessionHandler): unknown;
  };
  legacy.on('session_switch', handler);
  legacy.on('session_fork', handler);
}

export function scoutOwner(pi: ExtensionAPI) {
  let epoch = 0;
  const invalidate = () => { epoch++; };
  onScoutSession(pi, invalidate);
  pi.on('session_shutdown', invalidate);
  return (ctx: ExtensionContext) => {
    const sessionId = ctx.sessionManager.getSessionId(), observed = epoch;
    return { sessionId, generation: observed, current: () => epoch === observed && ctx.sessionManager.getSessionId() === sessionId };
  };
}
