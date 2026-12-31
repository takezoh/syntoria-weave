import { itemPreviewTool } from '../application/item-service';
import { ActionError, exact, object } from '../domain/values';
import { ITEM_APP_URI, ITEM_STATE_URI, acceptedItemResources, itemAppResource, itemStateResource } from './item-resources';
import {
  INVALID_PARAMS, INVALID_REQUEST, LEGACY_VERSIONS, METHOD_NOT_FOUND, SERVER_INFO_KEY,
  SUPPORTED_VERSIONS, negotiate, rpcError, type McpHeaders, type RequestId,
} from './protocol';

import {
  boolean, changeChoice, changeInput, expectedRevision, inputVocabulary, objectSchema, optionalItemType,
  query, results, resultSchema, schemaVersion, text, timestamp, uuid,
} from './item-tool-schemas';

export const itemServer = { name: 'action-tools', version: '0.4.0' };
const instructions = 'Read the current revision, preview the proposed change, then apply the same input with a new operation ID. After a lost response, look up the ID and preserve the exact arguments for replay. Events are hints to read get_changes. Saved perspectives may set view to list (the default, stored as no view member) or timeline, which renders the saved order as a reading Timeline with each match\'s date, Title, full Notes, Tags and row attention. order_by keys apply in the written order, so a later key decides ties.';
const page = { after_id: uuid, limit: { type: 'integer', minimum: 1, maximum: 50 } };
const proposal = { schemaVersion, expected_revision: expectedRevision, ...changeInput };
const proposalKeys = ['schemaVersion', 'expected_revision'];
const cacheable = { ttlMs: 0, cacheScope: 'private' };
const tool = (name: string, description: string, properties: Record<string, Record<string, unknown>>,
  output: Record<string, unknown>, required: string[] = [], conditions: Record<string, unknown> = {}, readOnlyHint = true) => ({
  name, description, annotations: { readOnlyHint },
  inputSchema: {
    ...objectSchema({ ...properties, store_scope: { ...text, description: 'Bind the request to the store_scope returned by list_items.' } }, required),
    ...conditions,
  },
  outputSchema: resultSchema(output),
});
const openItems = { ...tool('open_items', 'Open the same Item view and Comments used by Web and read the first page.', {}, results.list),
  _meta: {
    ui: { resourceUri: ITEM_APP_URI, visibility: ['model', 'app'] },
    'openai/ui': { entrypoints: [{ type: 'global' }, { type: 'thread' }] },
    'openai/outputTemplate': ITEM_APP_URI,
  },
};

const tools = [
  tool('list_items', 'Read Items at a store revision. Inbox means unfinished Actions with no explicit membership. For the next ID page, use next_id as after_id and pass the first change_cursor as snapshot_cursor. Use query_item_perspective for filtering and display order.', {
    ...page, inbox: boolean, snapshot_cursor: text,
  }, results.list, [], { if: { required: ['after_id'] }, then: { required: ['snapshot_cursor'] } }),
  tool('list_item_comments', 'Read Comments on one Item in creation order. Use next_id as after_id for the next page.', {
    ...page, item_id: uuid,
  }, results.commentList, ['item_id']),
  tool('list_item_tags', 'Read Tag definitions and direct Item–Tag assignments together at one revision.', {}, results.tags),
  tool('list_item_perspectives', 'Read saved View definitions, their optional Item type filters and optional view. A saved View is list by default (stored as no view member) or timeline, which renders each match\'s date, Title, full Notes, Tags and row attention in the saved order as a reading Timeline.', {}, results.perspectives),
  tool('query_item_perspective', 'Evaluate a saved View by ID or a temporary query with an optional Item type. A saved View also returns its definition and optional view; the query never saves a View. order_by keys apply in the written order, so a later key breaks ties left by earlier keys. A timeline view displays those same matches and order without re-sorting by date.', {
    id: uuid, query, type: optionalItemType, at: timestamp,
  }, results.view, [], {
    $defs: inputVocabulary,
    oneOf: [{ required: ['id'], not: { anyOf: [{ required: ['query'] }, { required: ['type'] }] } }, { required: ['query'], not: { required: ['id'] } }],
  }),
  tool('get_changes', 'Read committed Item operations after a snapshot or continuation cursor. On cursor reset, start from a fresh snapshot.', {
    cursor: text, limit: { type: 'integer', minimum: 1, maximum: 20 },
  }, results.feed, ['cursor']),
  tool('get_item_operation', 'Look up an exact operation ID after a lost response. A committed receipt identifies the saved result. An imported ID cannot be replayed or undone.', {
    operation_id: uuid,
  }, results.operation, ['operation_id']),
  tool(itemPreviewTool, 'With write permission, inspect the before and projected after records for a change or ordered batch at the current revision. Preview never reserves IDs, writes or enqueues delivery. For put_perspective, view list is the default and stored as no member, timeline selects the reading Timeline, omission on edit preserves it and list clears it.', {
    ...proposal,
  }, results.preview, proposalKeys, { $defs: inputVocabulary, ...changeChoice }),
  tool('apply_item_change', 'Apply a change or ordered batch atomically at the expected revision. Create referenced records first and change each record at most once. Reuse the exact operation ID and arguments only to resolve an unknown outcome. For put_perspective, view list is the default and stored as no member, timeline selects the reading Timeline, omission on edit preserves it and list clears it; a view-only edit is complete.', {
    ...proposal, operation_id: uuid,
  }, results.receipt, [...proposalKeys, 'operation_id'], { $defs: inputVocabulary, ...changeChoice }, false),
  tool('undo_item_change', 'Undo one committed Item operation, including a batch, when its records and their references still allow reversal. Uses its own operation ID and expected revision.', {
    schemaVersion, expected_revision: expectedRevision, operation_id: uuid, undo_of: uuid,
  }, results.receipt, [...proposalKeys, 'operation_id', 'undo_of'], {}, false),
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
  const cached = (body: Record<string, unknown>) => result(modern ? { ...body, ...cacheable } : body);
  switch (input.method) {
    case 'initialize':
      if (!modern) return result({
        protocolVersion: LEGACY_VERSIONS.includes(String(params.protocolVersion)) ? params.protocolVersion : LEGACY_VERSIONS.at(-1),
        capabilities, serverInfo: itemServer, instructions,
      });
      break;
    case 'server/discover':
      if (modern) return cached({ supportedVersions: SUPPORTED_VERSIONS, capabilities, instructions });
      break;
    case 'ping':
      if (!modern) return result({});
      break;
    case 'subscriptions/listen': {
      if (!modern) break;
      const filter = params.notifications;
      if (!filter || typeof filter !== 'object' || Array.isArray(filter))
        return rpcError(id, 400, INVALID_PARAMS, 'A notifications filter is required.');
      return { status: 200, body: null, listen: { id, serverInfo: itemServer, resources: acceptedItemResources(filter as Record<string, unknown>) } };
    }
    case 'resources/list': return cached({ resources: appHtml ? [itemAppResource, itemStateResource] : [itemStateResource] });
    case 'resources/templates/list':
      if (modern) return cached({ resourceTemplates: [] });
      break;
    case 'resources/read':
      if (appHtml && params.uri === ITEM_APP_URI) return cached({
        contents: [{ uri: ITEM_APP_URI, mimeType: itemAppResource.mimeType, text: appHtml,
          _meta: { ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } } } }],
      });
      if (params.uri === ITEM_STATE_URI) return cached({
        contents: [{ uri: ITEM_STATE_URI, mimeType: itemStateResource.mimeType, text: JSON.stringify(await invoke('list_items', {})) }],
      });
      return rpcError(id, 200, INVALID_PARAMS, 'Unknown resource.');
    case 'tools/list': return cached({ tools: available.filter(definition => canWrite || (definition.annotations.readOnlyHint && definition.name !== itemPreviewTool)) });
    case 'tools/call': {
      if (typeof params.name !== 'string' || !available.some(definition => definition.name === params.name))
        return rpcError(id, 200, INVALID_PARAMS, 'Unknown tool.');
      try {
        if (params.name === 'open_items') exact(object(params.arguments ?? {}), ['store_scope']);
        const data = await invoke(params.name === 'open_items' ? 'list_items' : params.name, params.arguments);
        return result({ content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data });
      } catch (error) {
        const code = error instanceof ActionError ? error.code : 'unavailable';
        const message = error instanceof ActionError ? error.message : 'Service unavailable.';
        const details = error instanceof ActionError ? error.details : {};
        return result({ isError: true, content: [{ type: 'text', text: code }], structuredContent: { error: { code, message, ...details } } });
      }
    }
  }
  return rpcError(id, modern ? 404 : 200, METHOD_NOT_FOUND, 'Method not found.');
}
