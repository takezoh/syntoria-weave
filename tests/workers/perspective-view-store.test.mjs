import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { bindItemStore } from '../../lib/adapters/d1/item-store.ts';
import { canonical } from '../../lib/domain/values.ts';
import { createItemService } from '../../lib/application/item-service.ts';
import { createFakeItemStore } from '../helpers/fake-item-store.mjs';
import { sqliteBinding } from '../helpers/item-sqlite.mjs';

const now = '2026-02-01T00:00:00.000Z';
const actor = { id: 'editor', kind: 'user' };
const credential = { issuer: 'https://access.example.test', subject: 'test-user', actor, channel: 'web', version: 1, canWrite: true };
const key = n => String(n).padStart(8, '0') + '-0000-4000-8000-000000000000';
const query = { order_by: [{ field: 'created_at', direction: 'desc' }] };

function fixture(t, create) {
  const result = create(t);
  const invoke = createItemService({
    store: result.store, access: credential, now: () => now,
    changeScope: async epoch => createHash('sha256').update(epoch).digest('base64url'), storeScope: async () => 'owner',
  });
  const apply = (operation, revision, change) => invoke('apply_item_change', {
    schemaVersion: 2, operation_id: key(operation), expected_revision: revision, change,
  });
  const undo = (operation, revision, target) => invoke('undo_item_change', {
    schemaVersion: 2, operation_id: key(operation), expected_revision: revision, undo_of: key(target),
  });
  return { ...result, invoke, apply, undo };
}

async function seedV1(f) {
  const definition = { id: key(1), name: 'Legacy', description: 'Original', revision: 1, created_at: now, updated_at: now,
    definition_version: 1, filter: { statuses: ['active'] } };
  const perspective = { type: null, definition };
  await f.store.commit({
    expected: await f.store.head(),
    stored: { payload: JSON.stringify({ name: 'seedV1' }), receipt: {
      operation_id: key(900), revision: 1, actor: credential.actor, committed_at: now, undo_of: null,
      changes: [{ table: 'perspectives', before: null, after: perspective }],
    } },
  });
}

function d1(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const dir = new URL('../../db/d1/migrations/', import.meta.url);
  for (const name of readdirSync(dir).filter(name => name.endsWith('.sql')).sort())
    sqlite.exec(readFileSync(new URL(name, dir), 'utf8'));
  sqlite.exec("INSERT INTO item_head VALUES ('owner', 0, 'epoch')");
  sqlite.prepare('INSERT INTO item_credentials VALUES (?, ?, ?, ?, ?, 1, 1, 1)')
    .run(credential.issuer, credential.subject, credential.channel, actor.id, actor.kind);
  return { sqlite, store: bindItemStore(sqliteBinding(sqlite), 'owner', credential, Number.MAX_SAFE_INTEGER) };
}

for (const [label, create] of [['Fake Item store', () => createFakeItemStore()], ['D1 Item adapter', d1]]) {
  test(`${label}: perspective view saves, lists, clears to default and Undo restores it`, async t => {
    const f = fixture(t, create);
    const created = await f.apply(10, 0, { kind: 'put_perspective', id: key(1), name: 'Reading', query, view: 'timeline' });
    assert.equal(created.changes[0].after.view, 'timeline');
    assert.equal(created.changes[0].after.definition.definition_version, 2);
    assert.equal((await f.invoke('list_item_perspectives', {})).perspectives[0].view, 'timeline');
    if (f.sqlite) {
      const row = f.sqlite.prepare('SELECT view, body FROM perspectives').get();
      assert.equal(row.view, 'timeline');
      assert.equal(Object.hasOwn(JSON.parse(row.body), 'view'), false, 'the physical view column is authoritative');
    }

    const listed = await f.apply(11, 1, { kind: 'put_perspective', id: key(2), name: 'Plain', view: 'list' });
    const plain = listed.changes[0].after;
    assert.equal(Object.hasOwn(plain, 'view'), false, 'list is normalized to no member');
    const afterPlain = (await f.invoke('list_item_perspectives', {})).perspectives.find(row => row.definition.id === key(2));
    assert.equal(Object.hasOwn(afterPlain, 'view'), false);

    const cleared = await f.apply(12, 2, { kind: 'put_perspective', id: key(1), view: 'list' });
    assert.equal(Object.hasOwn(cleared.changes[0].after, 'view'), false);
    assert.equal(cleared.changes[0].after.definition.name, 'Reading');
    assert.equal(cleared.changes[0].before.view, 'timeline');
    if (f.sqlite) assert.equal(f.sqlite.prepare('SELECT view FROM perspectives WHERE id=?').get(key(1)).view, null);

    const restored = await f.undo(13, 3, 12);
    assert.equal(restored.changes[0].after.view, 'timeline');
    assert.equal((await f.invoke('list_item_perspectives', {})).perspectives.find(row => row.definition.id === key(1)).view, 'timeline');
    if (f.sqlite) assert.equal(f.sqlite.prepare('SELECT view FROM perspectives WHERE id=?').get(key(1)).view, 'timeline');
  });

  test(`${label}: view edits preserve omitted view and definition replacement keeps the saved view`, async t => {
    const f = fixture(t, create);
    await f.apply(10, 0, { kind: 'put_perspective', id: key(1), name: 'Reading', query, view: 'timeline' });
    const renamed = await f.apply(11, 1, { kind: 'put_perspective', id: key(1), name: 'Renamed' });
    assert.equal(renamed.changes[0].after.view, 'timeline');
    const replaced = await f.apply(12, 2, {
      kind: 'put_perspective', id: key(1), query: { where: { field: 'status', op: 'eq', value: 'active' }, order_by: [{ field: 'title', direction: 'asc' }] },
    });
    assert.equal(replaced.changes[0].after.view, 'timeline');
    assert.deepEqual(replaced.changes[0].after.definition.query.order_by, [{ field: 'title', direction: 'asc', nulls: 'last' }]);
    const viewOnly = await f.apply(13, 3, { kind: 'put_perspective', id: key(1), view: 'list' });
    assert.equal(Object.hasOwn(viewOnly.changes[0].after, 'view'), false);
    assert.equal(viewOnly.changes[0].after.definition.name, 'Renamed');
    await assert.rejects(f.apply(14, 4, { kind: 'put_perspective', id: key(1), view: 'grid' }), { code: 'invalid_input' });
  });

  test(`${label}: metadata-only and view-only edits keep a v1 perspective definition and query edits upgrade it`, async t => {
    const f = fixture(t, create);
    await seedV1(f);
    const metadata = await f.apply(10, 1, { kind: 'put_perspective', id: key(1), name: 'Renamed', description: 'Updated context' });
    const renamed = metadata.changes[0].after;
    assert.equal(renamed.definition.definition_version, 1, 'metadata-only edits preserve v1');
    assert.deepEqual(renamed.definition.filter, { statuses: ['active'] });
    assert.equal(Object.hasOwn(renamed.definition, 'query'), false);
    assert.equal(Object.hasOwn(renamed, 'view'), false);
    const viewOnly = await f.apply(11, 2, { kind: 'put_perspective', id: key(1), view: 'timeline' });
    assert.equal(viewOnly.changes[0].after.definition.definition_version, 1, 'view-only edits preserve v1');
    assert.deepEqual(viewOnly.changes[0].after.definition.filter, { statuses: ['active'] });
    assert.equal(Object.hasOwn(viewOnly.changes[0].after.definition, 'query'), false);
    assert.equal(viewOnly.changes[0].after.view, 'timeline');
    if (f.sqlite) {
      const row = f.sqlite.prepare('SELECT view, body FROM perspectives WHERE id=?').get(key(1));
      assert.equal(row.view, 'timeline');
      const body = JSON.parse(row.body);
      assert.equal(body.definition.definition_version, 1);
      assert.deepEqual(body.definition.filter, { statuses: ['active'] });
      assert.equal(Object.hasOwn(body, 'view'), false);
    }
    const cleared = await f.apply(12, 3, { kind: 'put_perspective', id: key(1), view: 'list' });
    assert.equal(cleared.changes[0].after.definition.definition_version, 1, 'clearing view preserves v1');
    assert.equal(Object.hasOwn(cleared.changes[0].after, 'view'), false);
    const upgraded = await f.apply(13, 4, { kind: 'put_perspective', id: key(1), query: { where: { field: 'status', op: 'eq', value: 'active' } } });
    assert.equal(upgraded.changes[0].after.definition.definition_version, 2, 'query edits upgrade v1 to v2');
    assert.deepEqual(upgraded.changes[0].after.definition.query, { where: { field: 'status', op: 'eq', value: 'active' } });
    assert.equal(Object.hasOwn(upgraded.changes[0].after.definition, 'filter'), false);
    assert.equal(Object.hasOwn(upgraded.changes[0].after, 'view'), false);
  });

  test(`${label}: view writes replay identically and reject a different view under the same operation ID`, async t => {
    const f = fixture(t, create);
    await f.apply(10, 0, { kind: 'put_perspective', id: key(1), name: 'Reading', query, view: 'timeline' });
    const request = { schemaVersion: 2, operation_id: key(11), expected_revision: 1,
      change: { kind: 'put_perspective', id: key(1), view: 'list' } };
    const cleared = await f.invoke('apply_item_change', request);
    const replay = await f.invoke('apply_item_change', request);
    assert.deepEqual(replay, cleared);
    assert.equal((await f.invoke('list_item_perspectives', {})).perspectives[0].definition.revision, 2);
    await assert.rejects(f.invoke('apply_item_change', {
      ...request, change: { kind: 'put_perspective', id: key(1), view: 'timeline' },
    }), { code: 'operation_id_reused' });
    assert.equal((await f.invoke('list_item_perspectives', {})).perspectives[0].view, undefined);
    await assert.rejects(f.apply(12, 1, { kind: 'put_perspective', id: key(1), view: 'timeline' }), { code: 'revision_conflict' });
  });

  test(`${label}: preview and change receipts report the perspective view`, async t => {
    const f = fixture(t, create);
    const cursor = (await f.invoke('list_items', {})).change_cursor;
    const preview = await f.invoke('preview_item_change', {
      schemaVersion: 2, expected_revision: 0, change: { kind: 'put_perspective', id: key(1), name: 'Reading', query, view: 'timeline' },
    });
    assert.equal(preview.changes[0].after.view, 'timeline');
    const created = await f.apply(10, 0, { kind: 'put_perspective', id: key(1), name: 'Reading', query, view: 'timeline' });
    assert.equal(created.changes[0].after.view, 'timeline');
    const feed = await f.invoke('get_changes', { cursor });
    assert.equal(feed.changes[0].changes[0].after.view, 'timeline');
  });
}

test('D1 migration 0009 adds only a nullable constrained view column and leaves rows and receipts byte-identical', async t => {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const dir = new URL('../../db/d1/migrations/', import.meta.url);
  for (const name of ['0001_items.sql', '0002_event_delivery.sql', '0003_migration_safety.sql',
    '0004_imported_operation_reservations.sql', '0005_item_only_legacy_archive.sql', '0006_imported_operation_ids.sql',
    '0007_cutover_fence_generation.sql', '0008_comments.sql'])
    sqlite.exec(readFileSync(new URL(name, dir), 'utf8'));
  const perspectiveId = key(1), secondPerspectiveId = key(2), addOp = key(10), editOp = key(11), addSecondOp = key(12);
  const firstAt = '2026-01-01T00:00:00.000Z', secondAt = '2026-01-02T00:00:00.000Z', thirdAt = '2026-01-03T00:00:00.000Z';
  const definition = { id: perspectiveId, name: 'Existing', description: 'Exact', revision: 2, created_at: firstAt, updated_at: secondAt,
    definition_version: 2, query: { order_by: [{ field: 'created_at', direction: 'desc', nulls: 'last' }] } };
  const beforeDefinition = { ...definition, name: 'Original', revision: 1, updated_at: firstAt };
  const before = { type: null, definition: beforeDefinition };
  const after = { type: null, definition };
  const secondDefinition = { id: secondPerspectiveId, name: 'Second', description: '', revision: 3, created_at: thirdAt, updated_at: thirdAt,
    definition_version: 2, query: {} };
  const second = { type: null, definition: secondDefinition };
  const addRequest = { schemaVersion: 2, operation_id: addOp, expected_revision: 0, change: {
    kind: 'put_perspective', id: perspectiveId, name: 'Original', description: 'Exact', query: definition.query,
  } };
  const editRequest = { schemaVersion: 2, operation_id: editOp, expected_revision: 1, change: {
    kind: 'put_perspective', id: perspectiveId, name: 'Existing',
  } };
  const addSecondRequest = { schemaVersion: 2, operation_id: addSecondOp, expected_revision: 2, change: {
    kind: 'put_perspective', id: secondPerspectiveId, name: 'Second',
  } };
  const canonicalRequest = args => canonical({ name: 'apply_item_change', arguments: args });
  const addCanonical = canonicalRequest(addRequest), editCanonical = canonicalRequest(editRequest), addSecondCanonical = canonicalRequest(addSecondRequest);
  const addDelta = [{ table: 'perspectives', before: null, after: before }];
  const editDelta = [{ table: 'perspectives', before, after }];
  const addSecondDelta = [{ table: 'perspectives', before: null, after: second }];
  sqlite.exec("INSERT INTO item_head VALUES ('owner', 3, 'epoch')");
  sqlite.prepare('INSERT INTO item_credentials VALUES (?, ?, ?, ?, ?, 1, 1, 1)')
    .run(credential.issuer, credential.subject, credential.channel, actor.id, actor.kind);
  sqlite.prepare('INSERT INTO perspectives (user_id,id,revision,body) VALUES (?,?,?,?)')
    .run('owner', perspectiveId, 2, JSON.stringify(after));
  sqlite.prepare('INSERT INTO perspectives (user_id,id,revision,body) VALUES (?,?,?,?)')
    .run('owner', secondPerspectiveId, 3, JSON.stringify(second));
  for (const [operation, revision, canonical, committed, delta] of [
    [addOp, 1, addCanonical, firstAt, addDelta],
    [editOp, 2, editCanonical, secondAt, editDelta],
    [addSecondOp, 3, addSecondCanonical, thirdAt, addSecondDelta],
  ]) sqlite.prepare(`INSERT INTO operation_receipts
    (user_id,operation_id,revision,canonical_payload,actor_id,actor_kind,committed_at,undo_of,delta) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run('owner', operation, revision, canonical, actor.id, actor.kind, committed, null, JSON.stringify(delta));
  sqlite.prepare("INSERT INTO item_versions (user_id,entity,entity_key,revision) VALUES ('owner','perspectives',?,2)").run(perspectiveId);
  sqlite.prepare("INSERT INTO item_versions (user_id,entity,entity_key,revision) VALUES ('owner','perspectives',?,3)").run(secondPerspectiveId);
  const perspectiveRows = () => sqlite.prepare('SELECT user_id,id,revision,body FROM perspectives ORDER BY id').all().map(row => ({ ...row }));
  const receiptRows = () => sqlite.prepare('SELECT * FROM operation_receipts ORDER BY revision').all().map(row => ({ ...row }));
  const versionRows = () => sqlite.prepare('SELECT * FROM item_versions ORDER BY revision').all().map(row => ({ ...row }));
  const beforePerspectives = perspectiveRows(), beforeReceipts = receiptRows(), beforeVersions = versionRows();

  sqlite.exec(readFileSync(new URL('0009_perspective_view.sql', dir), 'utf8'));
  const columns = sqlite.prepare('PRAGMA table_info(perspectives)').all().map(column => ({ ...column }));
  const viewColumn = columns.find(column => column.name === 'view');
  assert.equal(Boolean(viewColumn), true);
  assert.equal(viewColumn.notnull, 0);
  assert.equal(viewColumn.dflt_value, null);
  assert.deepEqual(perspectiveRows(), beforePerspectives, 'existing Perspective rows are unchanged');
  assert.equal(sqlite.prepare('SELECT view FROM perspectives').get().view, null);
  assert.deepEqual(receiptRows(), beforeReceipts, 'existing receipts and deltas are unchanged');
  assert.deepEqual(versionRows(), beforeVersions);
  assert.throws(() => sqlite.prepare("UPDATE perspectives SET view='calendar'").run(), /CHECK constraint failed/);
  assert.equal(sqlite.prepare('SELECT view FROM perspectives').get().view, null);

  const store = bindItemStore(sqliteBinding(sqlite), 'owner', credential, Number.MAX_SAFE_INTEGER);
  const invoke = createItemService({
    store, access: credential, now: () => now,
    changeScope: async () => 'scope', storeScope: async () => 'scope',
  });
  const listed = await invoke('list_item_perspectives', {});
  assert.equal(listed.perspectives.length, 2);
  assert.deepEqual(listed.perspectives.filter(row => Object.hasOwn(row, 'view')), [], 'NULL reads as the default list');
  const replayedAdd = await invoke('apply_item_change', addRequest);
  assert.equal(replayedAdd.revision, 1);
  assert.deepEqual(replayedAdd.changes, addDelta, 'an old receipt is returned without recomputation');
  assert.equal((await store.head()).revision, 3, 'replay changes no head revision');
  await assert.rejects(invoke('apply_item_change', {
    ...addRequest, change: { ...addRequest.change, view: 'timeline' },
  }), { code: 'operation_id_reused' });
  await assert.rejects(invoke('apply_item_change', {
    ...addRequest, change: { ...addRequest.change, name: 'Different' },
  }), { code: 'operation_id_reused' });
  assert.deepEqual(perspectiveRows(), beforePerspectives, 'replay and rejected requests write no rows');
  assert.deepEqual(receiptRows(), beforeReceipts, 'replay and rejected requests write no receipts');

  const undone = await invoke('undo_item_change', {
    schemaVersion: 2, operation_id: key(13), expected_revision: 3, undo_of: editOp,
  });
  assert.equal(undone.revision, 4);
  const restored = undone.changes[0].after;
  assert.equal(restored.definition.name, 'Original');
  assert.equal(Object.hasOwn(restored, 'view'), false);
  assert.equal(sqlite.prepare('SELECT view FROM perspectives WHERE id=?').get(perspectiveId).view, null);
  assert.equal((await invoke('list_item_perspectives', {})).perspectives.find(row => row.definition.id === perspectiveId).definition.name, 'Original');
  assert.deepEqual(receiptRows().slice(0, 3), beforeReceipts, 'earlier receipts stay unchanged across Undo');

  const removed = await invoke('undo_item_change', {
    schemaVersion: 2, operation_id: key(14), expected_revision: 4, undo_of: addSecondOp,
  });
  assert.equal(removed.revision, 5);
  assert.deepEqual((await invoke('list_item_perspectives', {})).perspectives.map(row => row.definition.id), [perspectiveId]);
});
