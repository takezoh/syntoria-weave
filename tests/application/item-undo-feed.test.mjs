import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createItemService } from '../../lib/application/item-service.ts';
import { encodeChangeCursor } from '../../lib/domain/cursor-token.ts';
import { createFakeItemStore } from '../helpers/fake-item-store.mjs';

const actor = { id: 'synthetic-editor', kind: 'user' };
const scope = createHash('sha256').update('synthetic-epoch').digest('base64url');
const key = number => number.toString().padStart(8, '0') + '-0000-4000-8000-000000000000';

function setup() {
  const { store } = createFakeItemStore();
  const invoke = createItemService({
    store, access: { canWrite: true, actor }, now: () => '2026-10-14T09:00:00.000Z',
    changeScope: async () => scope, storeScope: async () => 'owner',
  });
  const write = (operation, revision, change) => invoke('apply_item_change', {
    schemaVersion: 2, operation_id: key(operation), expected_revision: revision, change,
  });
  const undo = (operation, revision, target) => invoke('undo_item_change', {
    schemaVersion: 2, operation_id: key(operation), expected_revision: revision, undo_of: key(target),
  });
  const feed = () => invoke('get_changes', { cursor: encodeChangeCursor(scope, 0, null), limit: 20 });
  return { invoke, write, undo, feed };
}

test('the change feed reports an Undo conflict exactly where the server refuses the Undo', async () => {
  const { write, undo, feed } = setup();
  await write(10, 0, { kind: 'put_item', id: key(1), title: 'First' });
  await write(11, 1, { kind: 'put_item', id: key(2), title: 'Unrelated' });
  await write(12, 2, { kind: 'put_item', id: key(1), title: 'Later correction' });

  const page = await feed();
  const conflictByRevision = Object.fromEntries(page.changes.map(row => [row.revision, row.undo_conflict]));
  assert.deepEqual(conflictByRevision, { 1: true, 2: false, 3: false });

  await assert.rejects(undo(20, 3, 10), error => error.code === 'undo_conflict');
  await undo(21, 3, 11);
  const undoRow = (await feed()).changes.find(row => row.revision === 4);
  assert.equal(undoRow.undo_of, key(11));
});

test('an Undo of a save is not in conflict while nothing later touched its records', async () => {
  const { write, feed } = setup();
  await write(10, 0, { kind: 'put_item', id: key(1), title: 'Only' });
  const [only] = (await feed()).changes;
  assert.equal(only.revision, 1);
  assert.equal(only.undo_conflict, false);
});
