import { ActionError, exact, object } from '../domain/values';
import { ITEM_APP_URI, ITEM_STATE_URI, acceptedItemResources, itemAppResource, itemStateResource } from './item-resources';
import {
  INVALID_PARAMS, INVALID_REQUEST, LEGACY_VERSIONS, METHOD_NOT_FOUND, SERVER_INFO_KEY,
  SUPPORTED_VERSIONS, negotiate, rpcError, type McpHeaders, type RequestId,
} from './protocol';

export const itemServer = { name: 'action-tools', version: '0.4.0' };
const instructions = 'Read list_items before edits. Preserve the exact operation ID and arguments after a lost response. Events hint that get_changes should be read.';
const uuid = { type: 'string', format: 'uuid' };
const page = { after_id: uuid, limit: { type: 'integer', minimum: 1, maximum: 50 } };
const write = { schemaVersion: { const: 2 }, operation_id: uuid, expected_revision: { type: 'integer', minimum: 0 } };
const tool = (name: string, description: string, properties: Record<string, unknown>, required: string[] = [], readOnlyHint = true) => ({
  name, description, annotations: { readOnlyHint },
  inputSchema: { type: 'object', properties: { ...properties, account_scope: { type: 'string', description: 'Bind an Item view request to the account_scope returned by list_items.' } }, required, additionalProperties: false },
});
const properties = (fields: Record<string, unknown>, kind: string, required: string[]) => ({
  type: 'object', properties: { kind: { const: kind }, ...fields }, required: ['kind', ...required], additionalProperties: false,
});
const text = { type: 'string' };
const count = { type: 'integer', minimum: 0 };
const bool = { type: 'boolean' };
const instant = { type: ['string', 'null'] };
const nullableId = { anyOf: [uuid, { type: 'null' }] };
const itemType = { enum: ['action', 'project'] };
const change = {
  oneOf: [
    properties({
      id: uuid, type: itemType, title: text, parent_id: nullableId, project_id: nullableId,
      status: { enum: ['active', 'on-hold', 'completed', 'dropped'] }, due_at: instant,
      defer_until: instant, defer_date: text, timezone: text, notes: text, metadata: text,
      description: text, order: count, project_order: count, flagged: bool,
    }, 'put_item', ['id']),
    properties({ id: uuid, item_id: uuid, reply_to: nullableId, text }, 'post_thread', ['id', 'item_id', 'text']),
    properties({ id: uuid, name: text, description: text, parent_id: nullableId, order: count }, 'put_tag', ['id']),
    properties({ item_id: uuid, tag_id: uuid, assigned: bool }, 'set_item_tag', ['item_id', 'tag_id', 'assigned']),
    properties({ id: uuid, name: text, description: text, type: { enum: ['action', 'project', null] },
      query: { type: 'object' } }, 'put_perspective', ['id']),
  ],
};
const openItems = { ...tool('open_items', 'Open the same Items and Threads used by the Web UI.', {}),
  _meta: {
    ui: { resourceUri: ITEM_APP_URI, visibility: ['model', 'app'] },
    'openai/ui': { entrypoints: [{ type: 'global' }, { type: 'thread' }] },
    'openai/outputTemplate': ITEM_APP_URI,
  },
};

const tools = [
  tool('list_items', 'Read a page of Items with its revision and starting change cursor. Pass the returned change_cursor as snapshot_cursor to continue the snapshot.', {
    ...page, inbox: bool, snapshot_cursor: text,
  }),
  tool('list_item_thread', 'Read posts on an Item.', { ...page, item_id: uuid }, ['item_id']),
  tool('list_item_perspectives', 'Read saved perspective definitions.', {}),
  tool('query_item_perspective', 'Evaluate a saved perspective at an optional explicit instant.', { id: uuid, at: text }, ['id']),
  tool('get_changes', 'Read committed Item operations after a snapshot or continuation cursor.', {
    cursor: text, limit: { type: 'integer', minimum: 1, maximum: 20 },
  }, ['cursor']),
  tool('get_item_operation', 'Look up the outcome of an operation after a lost response.', {
    operation_id: uuid,
  }, ['operation_id']),
  tool('apply_item_change', 'Apply one Item, Thread, tag or perspective change at the expected user revision.', { ...write, change },
    [...Object.keys(write), 'change'], false),
  tool('undo_item_change', 'Compensate an operation whose affected records still match its receipt.', { ...write, undo_of: uuid },
    [...Object.keys(write), 'undo_of'], false),
];

export async function dispatchItemMcp(
  raw: unknown, invoke: (name: string, args: unknown) => Promise<unknown>, canWrite: boolean, headers: McpHeaders, appHtml?: string,
) {
  const input = raw as { jsonrpc?: unknown; method?: unknown; id?: unknown; params?: Record<string, unknown> } | null;
  if (!input || input.jsonrpc !== '2.0' || typeof input.method !== 'string'
      || (input.id !== undefined && typeof input.id !== 'number' && typeof input.id !== 'string'))
    return rpcError(null, 400, INVALID_REQUEST, 'Invalid request.');
  const id = (input.id ?? null) as RequestId | null;
  const era = negotiate({ id, method: input.method, params: input.params }, headers);
  if ('status' in era) return era;
  if (input.method.startsWith('notifications/') && id === null) return { status: 202, body: null };
  if (id === null) return rpcError(null, 400, INVALID_REQUEST, 'Request ID required.');
  const modern = era.era === 'modern';
  const params = input.params ?? {};
  const capabilities = { tools: {}, resources: modern ? { subscribe: true } : {} };
  const available = appHtml ? [openItems, ...tools] : tools;
  const result = (body: Record<string, unknown>) => ({
    status: 200, body: { jsonrpc: '2.0', id, result: modern
      ? { ...body, resultType: 'complete', _meta: { [SERVER_INFO_KEY]: itemServer } }
      : body },
  });
  switch (input.method) {
    case 'initialize':
      if (!modern) return result({
        protocolVersion: LEGACY_VERSIONS.includes(String(params.protocolVersion)) ? params.protocolVersion : LEGACY_VERSIONS.at(-1),
        capabilities, serverInfo: itemServer, instructions,
      });
      break;
    case 'server/discover':
      if (modern) return result({ supportedVersions: SUPPORTED_VERSIONS, capabilities, instructions, ttlMs: 0, cacheScope: 'private' });
      break;
    case 'ping': return result({});
    case 'subscriptions/listen': {
      if (!modern) break;
      const filter = params.notifications;
      if (!filter || typeof filter !== 'object' || Array.isArray(filter))
        return rpcError(id, 400, INVALID_PARAMS, 'A notifications filter is required.');
      return { status: 200, body: null, listen: { id, serverInfo: itemServer, resources: acceptedItemResources(filter as Record<string, unknown>) } };
    }
    case 'resources/list': return result({ resources: appHtml ? [itemAppResource, itemStateResource] : [itemStateResource] });
    case 'resources/read':
      if (appHtml && params.uri === ITEM_APP_URI) return result({
        contents: [{ uri: ITEM_APP_URI, mimeType: itemAppResource.mimeType, text: appHtml,
          _meta: { ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } } } }],
      });
      if (params.uri === ITEM_STATE_URI) return result({
        contents: [{ uri: ITEM_STATE_URI, mimeType: itemStateResource.mimeType, text: JSON.stringify(await invoke('list_items', {})) }],
      });
      return rpcError(id, 200, INVALID_PARAMS, 'Unknown resource.');
    case 'tools/list': return result({ tools: available.filter(definition => canWrite || definition.annotations.readOnlyHint) });
    case 'tools/call': {
      if (typeof params.name !== 'string' || !available.some(definition => definition.name === params.name))
        return rpcError(id, 200, INVALID_PARAMS, 'Unknown tool.');
      try {
        if (params.name === 'open_items') exact(object(params.arguments ?? {}), ['account_scope']);
        const data = await invoke(params.name === 'open_items' ? 'list_items' : params.name, params.arguments);
        return result({ content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data });
      } catch (error) {
        const code = error instanceof ActionError ? error.code : 'unavailable';
        const message = error instanceof ActionError ? error.message : 'Service unavailable.';
        return result({ isError: true, content: [{ type: 'text', text: code }], structuredContent: { error: { code, message } } });
      }
    }
  }
  return rpcError(id, 200, METHOD_NOT_FOUND, 'Method not found.');
}
