import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

// Pi reports new, resumed and forked sessions through session_start.
type SessionHandler = (event: unknown, ctx: ExtensionContext) => void;
export function onScoutSession(pi: ExtensionAPI, handler: SessionHandler) {
  pi.on('session_start', handler);
  pi.on('session_tree', handler);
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
