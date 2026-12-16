import type { JWTVerifyGetKey } from 'jose';
import { bindItemStore, readItemAdmission } from '../../adapters/d1/item-store';
import { createItemService, itemWriteTools } from '../../application/item-service';
import { ActionError, exact, fail, object } from '../../domain/values';
import { encodeChangeCursor } from '../../data/model/cursor-token';
import { requireApprovedOrigin, readGuardedJson } from '../../http/request-guard';
import { dispatchItemMcp } from '../../mcp/item-dispatcher';
import { itemSse } from './item-sse';
import { consumeItemEvents, enqueueItemEvents, type ItemEventEnv } from './events';
import { accessFingerprint, createWorkerAccess, httpsAuthority, requireCsrf } from './access';

export interface ItemWorkerEnv extends ItemEventEnv {
  ASSETS: Fetcher;
  APP_ORIGIN: string;
  MCP_ORIGIN?: string;
  MCP_AUTHORIZATION_SERVER?: string;
  ACCESS_ISSUER: string;
  WEB_AUDIENCE: string;
  MCP_AUDIENCE: string;
  WRITE_MODE?: 'enabled' | 'blocked';
}
type Options = { keys?: JWTVerifyGetKey; now?: () => string; sendWebhook?: typeof fetch; itemAppHtml?: string; itemStreamInterval?: number };
const privateHeaders = { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' };

function json(data: unknown, status = 200, headers: HeadersInit = {}) {
  return Response.json(data, { status, headers: { ...privateHeaders, ...headers } });
}

function privateAsset(asset: Response) {
  const headers = new Headers(asset.headers);
  for (const [name, value] of Object.entries(privateHeaders)) headers.set(name, value);
  headers.set('content-security-policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  return new Response(asset.body, { status: asset.status, headers });
}

export function createItemWorker({ keys, now = () => new Date().toISOString(), sendWebhook, itemAppHtml, itemStreamInterval = 2_000 }: Options = {}) {
  const verifiers = new Map<string, ReturnType<typeof createWorkerAccess>>();
  const streams = new Map<string, number>();
  let activeStreams = 0;

  return {
    queue: (batch: MessageBatch<unknown>, env: ItemWorkerEnv) => consumeItemEvents(batch, env, now, sendWebhook),
    async fetch(request: Request, env: ItemWorkerEnv, context?: ExecutionContext): Promise<Response> {
      const url = new URL(request.url);
      const mcp = url.pathname === '/mcp';
      const metadata = url.pathname === '/.well-known/oauth-protected-resource'
        || url.pathname === '/.well-known/oauth-protected-resource/mcp';
      const channel = mcp || metadata ? 'mcp' : 'web';
      const allowed = channel === 'mcp' ? (env.MCP_ORIGIN ?? env.APP_ORIGIN) : env.APP_ORIGIN;
      if (url.origin !== allowed) return json({ error: { code: 'not_found' } }, 404);
      if (url.pathname === '/healthz' && request.method === 'GET') return json({ ok: true });
      try {
        if (metadata) {
          if (request.method !== 'GET' || !env.MCP_AUTHORIZATION_SERVER) return json({ error: { code: 'not_found' } }, 404);
          return json({
            resource: allowed + '/mcp', authorization_servers: [httpsAuthority(env.MCP_AUTHORIZATION_SERVER)],
            bearer_methods_supported: ['header'],
          });
        }
        requireApprovedOrigin(request, [allowed]);
        const verifierKey = JSON.stringify([env.ACCESS_ISSUER, env.WEB_AUDIENCE, env.MCP_AUDIENCE]);
        let verify = verifiers.get(verifierKey);
        if (!verify) {
          verify = createWorkerAccess(env.ACCESS_ISSUER, env.WEB_AUDIENCE, env.MCP_AUDIENCE, keys);
          verifiers.set(verifierKey, verify);
        }
        const identity = await verify(request, channel);
        const admission = await readItemAdmission(env.DATA, identity.issuer, identity.subject, channel);
        if (!admission) fail('forbidden', 'Access subject is not admitted.', 403);
        const store = bindItemStore(env.DATA, admission, identity.expires);
        const canWrite = admission.canWrite && env.WRITE_MODE === 'enabled';
        const recoverEvents = () => {
          if (context && env.ITEM_QUEUE) context.waitUntil(enqueueItemEvents(env, admission.user, now).catch(() => undefined));
        };
        const changeScope = (epoch: string) => accessFingerprint('item-feed', admission.user, epoch);
        const invoke = createItemService({
          store, admission, now, writeEnabled: env.WRITE_MODE === 'enabled',
          changeScope,
          accountScope: () => accessFingerprint('web-account', admission.user),
        });
        if (mcp) {
          if (request.method !== 'POST') return json({ error: { code: 'method_not_allowed' } }, 405, { allow: 'POST' });
          const reply = await dispatchItemMcp(await readGuardedJson(request, { allowedOrigins: [allowed] }), invoke, canWrite, {
            protocolVersion: request.headers.get('mcp-protocol-version')?.trim(),
            method: request.headers.get('mcp-method')?.trim(),
            name: request.headers.get('mcp-name')?.trim(),
          }, itemAppHtml);
          if ('listen' in reply && reply.listen) {
            if (!request.headers.get('accept')?.split(',').some(value => value.trim().split(';')[0] === 'text/event-stream'))
              fail('invalid_input', 'Accept text/event-stream to receive Item notifications.', 406);
            const concurrent = streams.get(admission.user) ?? 0;
            if (activeStreams >= 64 || concurrent >= 4) fail('unavailable', 'Too many active event streams. Reconnect later.', 429);
            activeStreams++;
            streams.set(admission.user, concurrent + 1);
            const release = () => {
              activeStreams--;
              const remaining = (streams.get(admission.user) ?? 1) - 1;
              if (remaining) streams.set(admission.user, remaining);
              else streams.delete(admission.user);
            };
            const stream = itemSse(reply.listen, async () => {
              const head = await store.head();
              const scope = await changeScope(head.epoch);
              return { revision: head.revision, scope, change_cursor: encodeChangeCursor(scope, head.revision) };
            }, request.signal, release, itemStreamInterval);
            return new Response(stream, { headers: { ...privateHeaders, 'cache-control': 'private, no-store, no-transform',
              'content-type': 'text/event-stream; charset=utf-8', 'x-accel-buffering': 'no' } });
          }
          if (reply.status === 200) recoverEvents();
          return reply.body === null ? new Response(null, { status: reply.status, headers: privateHeaders }) : json(reply.body, reply.status);
        }
        if (url.pathname === '/api/session' && request.method === 'GET') {
          const head = await store.head();
          return json({
            account_scope: await accessFingerprint('web-account', admission.user),
            csrf_token: await accessFingerprint('web-csrf', identity.assertion), can_write: canWrite && !head.write_fenced,
          });
        }
        if (url.pathname === '/api/items' && request.method === 'POST') {
          const body = object(await readGuardedJson(request, { allowedOrigins: [allowed] }));
          exact(body, ['name', 'arguments']);
          if (typeof body.name !== 'string') fail('invalid_input', 'Tool name is required.');
          if (itemWriteTools.some(tool => tool === body.name)) await requireCsrf(request, allowed, identity.assertion);
          const result = await invoke(body.name, body.arguments);
          recoverEvents();
          return json(result);
        }
        if (url.pathname.startsWith('/api/') || !['GET', 'HEAD'].includes(request.method))
          return json({ error: { code: 'not_found' } }, 404);
        return privateAsset(await env.ASSETS.fetch(request));
      } catch (error) {
        const status = error instanceof ActionError ? error.status : 503;
        const code = error instanceof ActionError ? error.code : 'unavailable';
        const message = error instanceof ActionError ? error.message : 'Service unavailable.';
        const headers: Record<string, string> = {};
        if (mcp && status === 401) headers['www-authenticate'] = env.MCP_AUTHORIZATION_SERVER
          ? `Bearer resource_metadata="${allowed}/.well-known/oauth-protected-resource/mcp"` : 'Bearer';
        return json({ error: { code, message } }, status, headers);
      }
    },
  };
}

export default createItemWorker();
