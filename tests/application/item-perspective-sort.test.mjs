import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createItemService } from '../../lib/application/item-service.ts';
import { createFakeItemStore } from '../helpers/fake-item-store.mjs';
import { createNavigationModel } from '../../lib/ui/model/navigation.ts';
import { projectItemSnapshot } from '../../lib/ui/model/item-projection.ts';

const ids = n => String(n).padStart(8, '0') + '-0000-4000-8000-000000000000';
const access = { canWrite: true, actor: { id: 'owner', kind: 'user' } };
const navigation = createNavigationModel();

function service() {
  const fake = createFakeItemStore();
  let now = '2026-09-01T00:00:00.000Z';
  let revision = 0;
  const invoke = createItemService({
    store: fake.store, access, now: () => now,
    changeScope: async epoch => createHash('sha256').update(epoch).digest('base64url'), storeScope: async () => 'owner',
  });
  async function write(change) {
    const result = await invoke('apply_item_change', {
      schemaVersion: 2, operation_id: ids(1000 + revision), expected_revision: revision, change,
    });
    revision = result.revision;
    return result;
  }
  async function add(id, title, { createdAt, dueAt = null, order } = {}) {
    if (createdAt) now = createdAt;
    await write({ kind: 'put_item', id, title, ...(dueAt ? { due_at: dueAt } : {}), ...(order === undefined ? {} : { order }) });
    return id;
  }
  async function savedView(id, query, view = 'timeline') {
    await write({ kind: 'put_perspective', id, name: 'Reading', query, ...(view ? { view } : {}) });
    return id;
  }
  /** One shared UI read assembled from the same committed Item state the API reads. */
  async function uiSnapshot() {
    const items = [];
    let after = null;
    let cursor = null;
    do {
      const page = await invoke('list_items', after === null ? { limit: 50 } : { limit: 50, after_id: after, snapshot_cursor: cursor });
      if (!cursor) cursor = page.change_cursor;
      items.push(...page.items);
      after = page.next_id;
    } while (after !== null);
    const tags = await invoke('list_item_tags', {});
    const views = await invoke('list_item_perspectives', {});
    const head = await invoke('list_items', { limit: 1 });
    return projectItemSnapshot({ revision: head.revision, items, tags: tags.tags, assignments: tags.assignments, perspectives: views.perspectives }, now);
  }
  return { invoke, add, write, savedView, uiSnapshot, setNow: value => { now = value; } };
}

async function displayed(snapshot, perspectiveId) {
  return navigation.present(snapshot, { ...navigation.initial(), view: 'perspective', perspectiveId }).actions.map(action => action.id);
}

test('multi-key order_by applies in the written order through query_item_perspective and the shared UI projection', async () => {
  const f = service();
  const t2 = '2026-10-02T00:00:00.000Z', t1 = '2026-10-01T00:00:00.000Z';
  const delta = await f.add(ids(1), 'Delta digest', { createdAt: t2, order: 1 });
  const alpha = await f.add(ids(2), 'Alpha digest', { createdAt: t2, order: 2 });
  const older = await f.add(ids(3), 'Charlie digest', { createdAt: t1, order: 3 });
  const firstTwin = await f.add(ids(4), 'Bravo digest', { createdAt: t2, order: 1 });
  const twin = await f.add(ids(5), 'Bravo digest', { createdAt: t2, order: 2 });

  const compositeId = await f.savedView(ids(101), {
    where: { field: 'status', op: 'in', values: ['active', 'on-hold', 'completed', 'dropped'] },
    order_by: [{ field: 'created_at', direction: 'desc' }, { field: 'title', direction: 'asc' }],
  });
  const queried = await f.invoke('query_item_perspective', { id: compositeId });
  assert.deepEqual(queried.items.map(row => row.id), [alpha, firstTwin, twin, delta, older],
    'created_at desc ties decide first, title asc separates them, and Action ID breaks the remaining twin tie');
  assert.equal(queried.perspective.view, 'timeline');
  assert.equal(Object.hasOwn(queried, 'view'), false, 'view is reported once through the saved perspective');
  assert.deepEqual(queried.perspective.definition.query.order_by, [
    { field: 'created_at', direction: 'desc', nulls: 'last' },
    { field: 'title', direction: 'asc', nulls: 'last' },
  ]);
  const snapshot = await f.uiSnapshot();
  assert.deepEqual(await displayed(snapshot, compositeId), queried.items.map(row => row.id), 'the shared UI shows the same saved order');

  const byTitleId = await f.savedView(ids(102), {
    where: { field: 'status', op: 'in', values: ['active', 'on-hold', 'completed', 'dropped'] },
    order_by: [{ field: 'title', direction: 'asc' }, { field: 'created_at', direction: 'desc' }],
  });
  const reversed = await f.invoke('query_item_perspective', { id: byTitleId });
  assert.deepEqual(reversed.items.map(row => row.id), [alpha, firstTwin, twin, older, delta],
    'reversing the keys produces the different order dictated by title first');
  const reversedSnapshot = await f.uiSnapshot();
  assert.deepEqual(await displayed(reversedSnapshot, byTitleId), reversed.items.map(row => row.id));

  const threeId = await f.savedView(ids(103), {
    where: { field: 'status', op: 'in', values: ['active', 'on-hold', 'completed', 'dropped'] },
    order_by: [{ field: 'created_at', direction: 'desc' }, { field: 'title', direction: 'asc' }, { field: 'order', direction: 'desc' }],
  });
  const three = await f.invoke('query_item_perspective', { id: threeId });
  assert.deepEqual(three.items.map(row => row.id), [alpha, twin, firstTwin, delta, older],
    'the third key moves the higher saved rank before the lower rank among identical date and title');
  assert.deepEqual(await displayed(await f.uiSnapshot(), threeId), three.items.map(row => row.id));
  const listOnly = await f.savedView(ids(104), {
    order_by: [{ field: 'created_at', direction: 'desc' }, { field: 'title', direction: 'asc' }],
  }, null);
  const listResponse = await f.invoke('query_item_perspective', { id: listOnly });
  assert.equal(Object.hasOwn(listResponse, 'view'), false);
  assert.equal(Object.hasOwn(listResponse.perspective, 'view'), false);
  assert.deepEqual(await displayed(await f.uiSnapshot(), listOnly), queried.items.map(row => row.id),
    'a list perspective keeps the same saved order without becoming a Timeline');
});

test('a second order_by key applies its own nulls placement to query_item_perspective and the shared UI order', async () => {
  const f = service();
  const undated = await f.add(ids(1), 'Digest');
  const early = await f.add(ids(2), 'Digest', { dueAt: '2026-09-02T00:00:00.000Z' });
  const late = await f.add(ids(3), 'Digest', { dueAt: '2026-09-03T00:00:00.000Z' });
  const firstId = await f.savedView(ids(101), {
    order_by: [{ field: 'title', direction: 'asc' }, { field: 'due_at', direction: 'asc', nulls: 'first' }],
  });
  const first = await f.invoke('query_item_perspective', { id: firstId });
  assert.deepEqual(first.perspective.definition.query.order_by, [
    { field: 'title', direction: 'asc', nulls: 'last' },
    { field: 'due_at', direction: 'asc', nulls: 'first' },
  ], 'the second key keeps its own nulls placement and only omitted placement defaults to last');
  assert.deepEqual(first.items.map(row => row.id), [undated, early, late]);
  assert.deepEqual(await displayed(await f.uiSnapshot(), firstId), [undated, early, late]);

  await f.write({
    kind: 'put_perspective', id: firstId,
    query: { order_by: [{ field: 'title', direction: 'asc' }, { field: 'due_at', direction: 'asc', nulls: 'last' }] },
  });
  const last = await f.invoke('query_item_perspective', { id: firstId });
  assert.deepEqual(last.perspective.definition.query.order_by, [
    { field: 'title', direction: 'asc', nulls: 'last' },
    { field: 'due_at', direction: 'asc', nulls: 'last' },
  ]);
  assert.deepEqual(last.items.map(row => row.id), [early, late, undated]);
  assert.deepEqual(await displayed(await f.uiSnapshot(), firstId), [early, late, undated]);
});
