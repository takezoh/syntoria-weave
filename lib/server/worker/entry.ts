import type { JWTVerifyGetKey } from 'jose';
import { bindItemStore, readItemCredential } from '../../adapters/d1/item-store';
import { createItemService, itemPreviewTool, itemWriteTools } from '../../application/item-service';
import { ActionError, exact, fail, object } from '../../domain/values';
import { encodeChangeCursor } from '../../domain/cursor-token';
import { requireApprovedOrigin, readGuardedJson } from '../../http/request-guard';
import { dispatchItemMcp } from '../../mcp/item-dispatcher';
import { itemSse } from './item-sse';
import { consumeItemEvents, enqueueItemEvents, type ItemEventEnv } from './events';
import { accessFingerprint, createWorkerAccess, httpsAuthority, matchesOwnerPolicy, requireCsrf } from './access';

export interface ItemWorkerEnv extends ItemEventEnv {
  ASSETS: Fetcher;
  APP_ORIGIN: string;
  MCP_ORIGIN?: string;
  MCP_AUTHORIZATION_SERVER?: string;
  ACCESS_ISSUER: string;
  WEB_AUDIENCE: string;
  MCP_AUDIENCE: string;
  OWNER_EMAIL: string;
}
type Options = { keys?: JWTVerifyGetKey; now?: () => string; sendWebhook?: typeof fetch; itemAppHtml?: string; itemStreamInterval?: number };
const privateHeaders = { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' };

function json(data: unknown, status = 200, headers: HeadersInit = {}) {
  return Response.json(data, { status, headers: { ...privateHeaders, ...headers } });
}

const strictAssetCsp = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
/** Cloudflare Static Assets redirects `/workspace.html` to `/workspace`; both URL paths name the widget document. */
const widgetDocumentPaths: ReadonlySet<string> = new Set(['/workspace.html', '/workspace']);

/** Pure CSP for private assets: only the widget document may be framed, and only by the same-origin shell. */
export function privateAssetCsp(pathname: string) {
  return widgetDocumentPaths.has(pathname) ? "frame-ancestors 'self'" : strictAssetCsp;
}

/** The widget is an inline document embedded only by the same-origin shell; every other asset keeps the strict policy. */
function privateAsset(asset: Response, pathname: string) {
  const headers = new Headers(asset.headers);
  for (const [name, value] of Object.entries(privateHeaders)) headers.set(name, value);
  const widget = widgetDocumentPaths.has(pathname);
  headers.set('x-frame-options', widget ? 'SAMEORIGIN' : 'DENY');
  if (!widget) headers.set('referrer-policy', 'no-referrer');
  headers.set('content-security-policy', privateAssetCsp(pathname));
  return new Response(asset.body, { status: asset.status, headers });
}

export function createItemWorker({ keys, now = () => new Date().toISOString(), sendWebhook, itemAppHtml, itemStreamInterval = 2_000 }: Options = {}) {
  const verifiers = new Map<string, ReturnType<typeof createWorkerAccess>>();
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
      if (url.pathname === '/runtime-config.json' && request.method === 'GET') return json({ apiOrigin: allowed, authProvider: 'access', appName: null });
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
        const owner = env.OWNER_ID;
        if (!owner || !matchesOwnerPolicy(identity, channel, env.OWNER_EMAIL))
          fail('forbidden', 'An owner or authorized Bot credential is required.', 403);
        const credential = await readItemCredential(env.DATA, owner, { issuer: identity.issuer, subject: identity.subject,
          channel, kind: identity.kind });
        if (!credential) fail('forbidden', 'The credential is not allowed.', 403);
        const store = bindItemStore(env.DATA, owner, credential, identity.expires);
        const recoverEvents = () => {
          if (context && env.ITEM_QUEUE) context.waitUntil(enqueueItemEvents(env, now).catch(() => undefined));
        };
        const changeScope = (epoch: string) => accessFingerprint('item-feed', owner, env.APP_ORIGIN, epoch);
        const storeScope = () => accessFingerprint('item-store', owner, env.APP_ORIGIN);
        const access = { actor: credential.actor, canWrite: credential.canWrite };
        const invoke = createItemService({ store, access, now, changeScope, storeScope });
        if (mcp) {
          if (request.method !== 'POST') return json({ error: { code: 'method_not_allowed' } }, 405, { allow: 'POST' });
          const requestBody = await readGuardedJson(request, { allowedOrigins: [allowed] });
          let preview = false;
          const reply = await dispatchItemMcp(requestBody, (name, args) => {
            preview = name === itemPreviewTool;
            return invoke(name, args);
          }, credential.canWrite, {
            protocolVersion: request.headers.get('mcp-protocol-version')?.trim(),
            method: request.headers.get('mcp-method')?.trim(),
            name: request.headers.get('mcp-name')?.trim(),
          }, itemAppHtml);
          if ('listen' in reply && reply.listen) {
            if (!request.headers.get('accept')?.split(',').some(value => value.trim().split(';')[0] === 'text/event-stream'))
              fail('invalid_input', 'Accept text/event-stream to receive Item notifications.', 406);
            if (activeStreams >= 4) fail('unavailable', 'Too many active event streams. Reconnect later.', 429);
            activeStreams++;
            const release = () => { activeStreams--; };
            const stream = itemSse(reply.listen, async () => {
              const head = await store.head();
              const scope = await changeScope(head.epoch);
              return { revision: head.revision, scope, change_cursor: encodeChangeCursor(scope, head.revision) };
            }, request.signal, release, itemStreamInterval);
            return new Response(stream, { headers: { ...privateHeaders, 'cache-control': 'private, no-store, no-transform',
              'content-type': 'text/event-stream; charset=utf-8', 'x-accel-buffering': 'no' } });
          }
          if (reply.status === 200 && !preview) recoverEvents();
          return reply.body === null ? new Response(null, { status: reply.status, headers: privateHeaders }) : json(reply.body, reply.status);
        }
        if (url.pathname === '/api/session' && request.method === 'GET') {
          const head = await store.head();
          return json({
            store_scope: await storeScope(),
            csrf_token: await accessFingerprint('web-csrf', identity.assertion), can_write: credential.canWrite && !head.write_fenced,
          });
        }
        if (url.pathname === '/api/items' && request.method === 'POST') {
          const body = object(await readGuardedJson(request, { allowedOrigins: [allowed] }));
          exact(body, ['name', 'arguments']);
          if (typeof body.name !== 'string') fail('invalid_input', 'Tool name is required.');
          if (itemWriteTools.some(tool => tool === body.name)) await requireCsrf(request, allowed, identity.assertion);
          const result = await invoke(body.name, body.arguments);
          if (body.name !== itemPreviewTool) recoverEvents();
          return json(result);
        }
        if (url.pathname.startsWith('/api/') || !['GET', 'HEAD'].includes(request.method))
          return json({ error: { code: 'not_found' } }, 404);
        return privateAsset(await env.ASSETS.fetch(request), url.pathname);
      } catch (error) {
        const status = error instanceof ActionError ? error.status : 503;
        const code = error instanceof ActionError ? error.code : 'unavailable';
        const message = error instanceof ActionError ? error.message : 'Service unavailable.';
        const details = error instanceof ActionError ? error.details : {};
        const headers: Record<string, string> = {};
        if (mcp && status === 401) headers['www-authenticate'] = env.MCP_AUTHORIZATION_SERVER
          ? `Bearer resource_metadata="${allowed}/.well-known/oauth-protected-resource/mcp"` : 'Bearer';
        return json({ error: { code, message, ...details } }, status, headers);
      }
    },
  };
}

export default createItemWorker();
