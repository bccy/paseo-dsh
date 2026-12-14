/** The controller is optional in base+bridge profiles. Reuse its underlying
 * sessionQuery/sessionProjections APIs there (DSH 0.3.x): non-activating read
 * and migration distinction, with no agent create/resume. */
export async function readSessionProjections(ctx, sessionId, signal, keys) {
  const controller = ctx.get('sessionController');
  if (typeof controller?.projections === 'function') {
    return controller.projections({ sessionId, ...(Array.isArray(keys) && keys.length > 0 ? { keys } : {}) }, signal);
  }
  const keyList = Array.isArray(keys) && keys.length > 0 ? keys : undefined;
  const live = () => {
    const session = ctx.get('sessions')?.get(sessionId);
    if (!session) return undefined;
    const registry = ctx.get('sessionProjections');
    if (!registry) throw new Error('sessionProjections is not mounted in this profile');
    const result = keyList === undefined
      ? registry.getProjections(session)
      : registry.getProjections(session, keyList);
    if (result && typeof result === 'object' && 'error' in result) {
      throw new Error(typeof result.error === 'string'
        ? result.error
        : String(result.error?.message ?? 'Session projections failed'));
    }
    return { kind: 'sequenced', asOfSeq: result.asOfSeq, values: result.values };
  };
  signal.throwIfAborted();
  const current = live();
  if (current) return current;
  const persistence = ctx.get('sessionPersistence');
  if (!persistence) throw new Error('sessionPersistence is not mounted in this profile');
  const stored = await persistence.stat(sessionId, { signal });
  signal.throwIfAborted();
  const attached = live();
  if (attached) return attached;
  if (!stored) return null;
  if (stored.formatStatus === 'migration-required') {
    const registry = ctx.get('sessionProjections');
    const cached = keyList === undefined
      ? registry?.getProjectionsFromCache?.(stored.header)?.values
      : registry?.getProjectionsFromCache?.(stored.header, keyList)?.values;
    return { kind: 'migration-required', values: { ...cached } };
  }
  const query = ctx.get('sessionQuery');
  if (!query) throw new Error('sessionQuery is not mounted in this profile');
  let observation;
  try {
    observation = await query.observeSession(sessionId, { signal });
    signal.throwIfAborted();
    if (!observation.projections) throw new Error('Session projections are unavailable');
    return { kind: 'sequenced', asOfSeq: observation.projections.asOfSeq, values: observation.projections.values };
  } catch (error) {
    if (error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return live() ?? null;
    throw error;
  } finally {
    observation?.[Symbol.dispose]();
  }
}
