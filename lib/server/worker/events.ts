import { bindItemEvents, type ItemEvent } from '../../adapters/d1/item-events';
import { base64, parseSigningSecret } from '../../webhook/signing';
import { accessFingerprint } from './access';

export type ItemEventEnv = Readonly<{
  DATA: D1Database;
  OWNER_ID: string;
  ITEM_QUEUE?: Queue<ItemEvent>;
  ITEM_DLQ_NAME?: string;
  WEBHOOK_DESTINATIONS?: string;
}>;

export async function enqueueItemEvents(env: ItemEventEnv, now: () => string) {
  if (!env.ITEM_QUEUE) return;
  const store = bindItemEvents(env.DATA);
  for (const event of await store.pending()) {
    await env.ITEM_QUEUE.send(event, { contentType: 'json' });
    await store.markEnqueued(event, now());
  }
}

function receiver(raw: string | undefined, receiverId: string) {
  const destinations = JSON.parse(raw ?? '{}');
  const record = Object.hasOwn(destinations, receiverId) ? destinations[receiverId] : null;
  if (!record || typeof record.url !== 'string') throw new Error('Unknown webhook destination.');
  const url = new URL(record.url);
  const secret = parseSigningSecret(record.secret);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || !secret)
    throw new Error('Invalid webhook destination.');
  return { url, secret };
}

function validEvent(body: unknown): body is ItemEvent {
  if (!body || typeof body !== 'object') return false;
  const event = body as Partial<ItemEvent>;
  return typeof event.user_id === 'string' && event.user_id.length > 0 && event.user_id.length <= 512
    && typeof event.epoch === 'string' && event.epoch.length > 0 && event.epoch.length <= 512
    && Number.isSafeInteger(event.revision) && event.revision! > 0
    && (event.attempt === undefined || (Number.isSafeInteger(event.attempt) && event.attempt >= 0 && event.attempt < Number.MAX_SAFE_INTEGER));
}

async function notify(env: ItemEventEnv, event: ItemEvent, now: () => string, send: typeof fetch) {
  const store = bindItemEvents(env.DATA);
  if (await store.deliveryPaused(event)) throw new Error('Event delivery is paused.');
  const targets = await store.destinations(event);
  if (targets.length > 16) throw new Error('Too many webhook subscriptions for this event.');
  let failed = false;
  for (const target of targets) {
    try {
      const { url, secret } = receiver(env.WEBHOOK_DESTINATIONS, target.receiver_id);
      const eventId = await accessFingerprint('item-event', event.user_id, event.epoch,
        String(event.revision), target.id, String(target.generation));
      const timestamp = Math.floor(Date.parse(now()) / 1000);
      const body = JSON.stringify({ type: 'items.changed', revision: event.revision });
      const encoder = new TextEncoder();
      const key = await crypto.subtle.importKey('raw', Uint8Array.from(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const digest = await crypto.subtle.sign('HMAC', key, encoder.encode(eventId + '.' + timestamp + '.' + body));
      if (!await store.active(event, target)) continue;
      const response = await send(url, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10_000), body,
        headers: {
          'content-type': 'application/json', 'webhook-id': eventId, 'webhook-timestamp': String(timestamp),
          'webhook-signature': 'v1,' + base64(new Uint8Array(digest)),
        },
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error('Webhook delivery failed.');
      await store.markDelivered(event, target, now());
    } catch {
      failed = true;
    }
  }
  if (failed || await store.deliveryPaused(event)) throw new Error('One or more webhook deliveries need retry.');
}

export async function consumeItemEvents(
  batch: MessageBatch<unknown>, env: ItemEventEnv, now: () => string, send: typeof fetch = fetch,
) {
  const deadLetter = env.ITEM_DLQ_NAME !== undefined && batch.queue === env.ITEM_DLQ_NAME;
  for (const message of batch.messages) {
    if (!validEvent(message.body) || message.body.user_id !== env.OWNER_ID) {
      if (deadLetter) message.retry();
      else message.ack();
      continue;
    }
    try {
      if (deadLetter) await bindItemEvents(env.DATA).recordDeadLetter(message.body, now());
      else await notify(env, message.body, now, send);
      message.ack();
    } catch {
      message.retry({ delaySeconds: Math.min(600, 5 * 2 ** message.attempts) });
    }
  }
}
