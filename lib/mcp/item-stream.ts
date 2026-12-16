import { ITEM_STATE_URI } from './item-resources';
import { SERVER_INFO_KEY, SUBSCRIPTION_ID_KEY, type RequestId } from './protocol';

export type ItemCheckpoint = Readonly<{ revision: number; scope: string; change_cursor: string }>;
type Ports = Readonly<{
  current(): Promise<ItemCheckpoint>;
  clock(): number;
  wait(ms: number): Promise<void>;
}>;
type Options = Readonly<{ signal: AbortSignal; intervalMs: number; lifetimeMs: number }>;

export function itemCheckpointChanged(previous: ItemCheckpoint, next: ItemCheckpoint) {
  if (next.scope !== previous.scope || next.revision < previous.revision) return 'reset';
  return next.revision > previous.revision ? 'changed' : 'idle';
}

export async function* itemStreamFrames(
  id: RequestId, resources: readonly string[], serverInfo: object, ports: Ports, { signal, intervalMs, lifetimeMs }: Options,
) {
  const deadline = ports.clock() + lifetimeMs;
  const meta = { [SUBSCRIPTION_ID_KEY]: id };
  const notification = (method: string, params: object) => ({
    jsonrpc: '2.0', method, params: { ...params, _meta: meta },
  });
  const hint = (point: ItemCheckpoint) => ({
    jsonrpc: '2.0', method: 'notifications/resources/updated',
    params: { uri: ITEM_STATE_URI, _meta: { ...meta, revision: point.revision, change_cursor: point.change_cursor } },
  });
  let current = resources.length ? await ports.current() : null;
  if (signal.aborted || ports.clock() >= deadline) return;
  yield notification('notifications/subscriptions/acknowledged',
    { notifications: resources.length ? { resourceSubscriptions: resources } : {} });
  if (!current) {
    yield { jsonrpc: '2.0', id, result: { resultType: 'complete', _meta: { ...meta, [SERVER_INFO_KEY]: serverInfo } } };
    return;
  }
  if (signal.aborted) return;
  yield hint(current);
  while (!signal.aborted) {
    const remaining = deadline - ports.clock();
    if (remaining <= 0) return;
    await ports.wait(Math.min(remaining, intervalMs));
    if (signal.aborted || ports.clock() >= deadline) return;
    const next = await ports.current();
    if (signal.aborted || ports.clock() >= deadline) return;
    const change = itemCheckpointChanged(current, next);
    if (change === 'reset') return;
    if (change === 'changed') yield hint(next);
    current = next;
  }
}
