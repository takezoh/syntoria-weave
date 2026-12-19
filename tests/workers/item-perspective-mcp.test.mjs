import assert from 'node:assert/strict';
import test from 'node:test';
import { createItemService } from '../../lib/application/item-service.ts';
import { dispatchItemMcp } from '../../lib/mcp/item-dispatcher.ts';
import { createFakeItemStore } from '../helpers/fake-item-store.mjs';

const key = n => String(n).padStart(8, '0') + '-0000-4000-8000-000000000000';
const access = { canWrite: true, actor: { id: 'owner', kind: 'user' } };
const now = '2026-02-01T00:00:00.000Z';

async function rpc(method, params, invoke) {
  const response = await dispatchItemMcp({ jsonrpc: '2.0', id: 1, method, params }, invoke ?? (async () => ({})), true, {});
  assert.equal(response.status, 200);
  return response.body.result;
}

test('Item MCP schemas and instructions publish the perspective view and written-order sorting', async () => {
  const tools = (await rpc('tools/list', {})).tools;
  const apply = tools.find(tool => tool.name === 'apply_item_change');
  const put = apply.inputSchema.properties.change.oneOf.find(schema => schema.properties.kind.const === 'put_perspective');
  assert.deepEqual(put.properties.view.enum, ['list', 'timeline']);
  assert.match(put.properties.view.description, /default/);
  assert.match(put.properties.view.description, /Timeline/);
  assert.match(put.description, /default/);
  assert.match(put.description, /time line|timeline/i);
  assert.match(put.description, /view-only edit is complete/);
  assert.match(put.description, /Only an edit that supplies query/);
  assert.match(put.description, /keep the current definition version/);
  const batchPut = apply.inputSchema.properties.changes.items.oneOf.find(schema => schema.properties.kind.const === 'put_perspective');
  assert.deepEqual(batchPut.properties.view.enum, ['list', 'timeline']);

  const list = tools.find(tool => tool.name === 'list_item_perspectives');
  assert.match(list.description, /timeline/i);
  const perspectiveSchema = list.outputSchema.oneOf[0].properties.perspectives.items;
  assert.deepEqual(perspectiveSchema.properties.view.enum, ['list', 'timeline']);
  assert.equal(perspectiveSchema.required.includes('view'), false, 'list perspectives omit the member');

  const query = tools.find(tool => tool.name === 'query_item_perspective');
  assert.match(query.description, /written order/);
  assert.match(query.description, /without re-sorting by date/);
  const viewOutput = query.outputSchema.oneOf[0];
  assert.equal(Object.hasOwn(viewOutput.properties, 'view'), false, 'view is reported once through perspective.view');
  assert.deepEqual(viewOutput.properties.perspective.properties.view.enum, ['list', 'timeline']);
  assert.deepEqual(viewOutput.required, ['items', 'revision', 'evaluated_at']);
  assert.match(query.inputSchema.properties.query.description, /written order/);

  const preview = tools.find(tool => tool.name === 'preview_item_change');
  assert.match(preview.description, /put_perspective/);
  assert.match(preview.description, /timeline/i);
  const instructions = (await rpc('initialize', { protocolVersion: '2025-11-25' })).instructions;
  assert.match(instructions, /view/);
  assert.match(instructions, /timeline/i);
  assert.match(instructions, /written order/);
});

test('Item MCP put_perspective view round-trips through preview, list, query and delta responses', async () => {
  const fake = createFakeItemStore();
  const invoke = createItemService({
    store: fake.store, access, now: () => now,
    changeScope: async () => 'a'.repeat(43), storeScope: async () => 'b'.repeat(43),
  });
  const call = async (name, args) => (await rpc('tools/call', { name, arguments: args }, invoke)).structuredContent;
  const initial = await call('list_items', { limit: 1 });
  const created = await call('apply_item_change', {
    schemaVersion: 2, operation_id: key(10), expected_revision: 0,
    change: { kind: 'put_perspective', id: key(1), name: 'Reading', query: { order_by: [{ field: 'created_at', direction: 'desc' }] }, view: 'timeline' },
  });
  assert.equal(created.changes[0].after.view, 'timeline');
  const listed = await call('list_item_perspectives', {});
  assert.equal(listed.perspectives[0].view, 'timeline');
  const queried = await call('query_item_perspective', { id: key(1), at: now });
  assert.equal(queried.perspective.view, 'timeline');
  assert.equal(Object.hasOwn(queried, 'view'), false, 'the saved perspective is the single place reporting view');
  assert.deepEqual(queried.perspective.definition.query.order_by, [{ field: 'created_at', direction: 'desc', nulls: 'last' }]);
  const preview = await call('preview_item_change', {
    schemaVersion: 2, expected_revision: 1, change: { kind: 'put_perspective', id: key(1), view: 'list' },
  });
  assert.equal(Object.hasOwn(preview.changes[0].after, 'view'), false);
  assert.equal(preview.changes[0].after.definition.name, 'Reading');
  const cleared = await call('apply_item_change', {
    schemaVersion: 2, operation_id: key(11), expected_revision: 1, change: { kind: 'put_perspective', id: key(1), view: 'list' },
  });
  assert.equal(Object.hasOwn(cleared.changes[0].after, 'view'), false);
  const feed = await call('get_changes', { cursor: initial.change_cursor });
  assert.deepEqual(feed.changes.map(row => row.revision), [1, 2]);
  assert.equal(feed.changes[0].changes[0].after.view, 'timeline');
  assert.equal(feed.changes[1].changes[0].before.view, 'timeline');
  assert.equal(Object.hasOwn(feed.changes[1].changes[0].after, 'view'), false);
  const replay = await call('list_item_perspectives', {});
  assert.equal(Object.hasOwn(replay.perspectives[0], 'view'), false);
});
