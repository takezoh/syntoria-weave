import { itemStreamFrames, type ItemCheckpoint } from '../../mcp/item-stream';
import type { RequestId } from '../../mcp/protocol';

export function itemSse(
  { id, resources, serverInfo }: { id: RequestId; resources: readonly string[]; serverInfo: object },
  current: () => Promise<ItemCheckpoint>, signal: AbortSignal, release: () => void, intervalMs: number,
) {
  const controller = new AbortController();
  const lifetimeMs = 25_000;
  const deadline = setTimeout(stop, lifetimeMs);
  function stop() {
    if (controller.signal.aborted) return;
    clearTimeout(deadline);
    controller.abort();
    signal.removeEventListener('abort', stop);
    release();
  }
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  const wait = (ms: number) => new Promise<void>(resolve => {
    if (controller.signal.aborted) { resolve(); return; }
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', done);
      resolve();
    }
    controller.signal.addEventListener('abort', done, { once: true });
  });
  const frames = itemStreamFrames(id, resources, serverInfo, { current, clock: Date.now, wait },
    { signal: controller.signal, intervalMs, lifetimeMs });
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async pull(stream) {
      try {
        const next = await frames.next();
        if (!controller.signal.aborted && !next.done) {
          stream.enqueue(encoder.encode('event: message\ndata: ' + JSON.stringify(next.value) + '\n\n'));
          return;
        }
      } catch {
        // A lost or revoked connection ends the stream without exposing its data or credentials.
      }
      stop();
      stream.close();
    },
    async cancel() {
      stop();
      await frames.return(undefined);
    },
  });
}
