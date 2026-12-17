import assert from 'node:assert/strict';
import test from 'node:test';
import { deferBeyondDueWarnings, evaluateItemPerspective, itemUndoConflicts, planItemChange, planItemUndo } from '../../lib/domain/item.ts';
import { orderItemsForView } from '../../lib/domain/order.ts';

const ids = Array.from({ length: 9 }, (_, i) => `0000000${i}-0000-4000-8000-000000000000`);
const now = '2026-01-01T00:00:00.000Z';
const basis = { items: [], comments: [], assignments: [], tags: [], perspectives: [] };
const context = revision => ({ revision, now, actor: { id: 'synthetic-editor', kind: 'user' } });
const createItem = (snapshot, id, fields = {}, revision = 1) => planItemChange(snapshot, {
  kind: 'put_item', id, title: id, ...fields,
}, context(revision))[0].after;

test('Item type changes keep identity, placement and both ranks, including an explicit rank after the largest sibling rank', () => {
  const parent = createItem(basis, ids[0], { type: 'project', project_order: Number.MAX_SAFE_INTEGER });
  const item = createItem({ ...basis, items: [parent] }, ids[1], { project_id: parent.id, order: 3 });
  const snapshot = { ...basis, items: [parent, item] };
  const [delta] = planItemChange(snapshot, { kind: 'put_item', id: item.id, type: 'project', project_order: 8 }, context(2));
  assert.equal(delta.after.id, item.id);
  assert.equal(delta.after.project_id, parent.id);
  assert.equal(delta.after.order, 3);
  assert.equal(delta.after.project_order, 8);
  const [undo] = planItemUndo({ ...snapshot, items: [parent, delta.after] }, [delta], context(3));
  assert.equal(undo.after.id, item.id);
  assert.equal(undo.after.type, 'action');
  assert.equal(undo.after.project_order, null);
  assert.equal(snapshot.items[1], item);
});

test('standard View uses containment and type ranks independently of input order, including partial pages', () => {
  const parent = createItem(basis, ids[4], { type: 'project', order: 7, project_order: 1 });
  const known = { ...basis, items: [parent] };
  const laterProject = createItem(known, ids[0], { type: 'project', order: 0, project_order: 4 });
  const laterChild = createItem(known, ids[1], { parent_id: parent.id, order: 3 });
  const earlierChild = createItem(known, ids[3], { parent_id: parent.id, order: 2 });
  const input = [laterChild, laterProject, earlierChild, parent];
  const expected = [parent, earlierChild, laterChild, laterProject];
  assert.deepEqual(orderItemsForView(input), expected);
  assert.deepEqual(orderItemsForView([...input].reverse()), expected);
  assert.deepEqual(orderItemsForView(input.slice(0, 3)), expected.slice(1));
  assert.deepEqual(input, [laterChild, laterProject, earlierChild, parent]);
});

test('Item perspectives order projects by project rank and keep working when a membership target changes type', () => {
  const parent = createItem(basis, ids[0], { type: 'project' });
  const peer = createItem({ ...basis, items: [parent] }, ids[1], { type: 'project', project_id: parent.id, order: 1, project_order: 4 });
  const member = createItem({ ...basis, items: [parent, peer] }, ids[2], { type: 'project', project_id: parent.id, order: 2, project_order: 3 });
  const snapshot = { ...basis, items: [parent, member, peer] };
  const perspective = { type: 'project', definition: { query: { where: {
    field: 'project_id', op: 'eq', value: parent.id,
  } }, definition_version: 2 } };
  const [conversion] = planItemChange(snapshot, { kind: 'put_item', id: parent.id, type: 'action' }, context(2));
  assert.deepEqual(evaluateItemPerspective({ ...snapshot, items: [conversion.after, member, peer] }, perspective, now)
    .map(item => item.id), [member.id, peer.id]);
});

test('containment controls completion and Defer while explicit membership and Comments stay intact', () => {
  const root = createItem(basis, ids[0], { type: 'project', defer_date: '2026-01-03', timezone: 'Asia/Tokyo' });
  const child = createItem({ ...basis, items: [root] }, ids[1], { parent_id: root.id, status: 'on-hold' });
  const member = createItem({ ...basis, items: [root, child] }, ids[2], { project_id: root.id });
  const before = { ...basis, items: [root, child, member] };
  const comment = planItemChange(before, { kind: 'post_comment', id: ids[3], item_id: root.id, text: 'Exact\ncontext' }, context(2))[0].after;
  const snapshot = { ...before, comments: [comment] };
  const perspective = { type: null, definition: { definition_version: 2, query: {} } };
  const rows = evaluateItemPerspective(snapshot, perspective, now);
  assert.deepEqual(rows.map(row => [row.id, row.is_deferred]), [[root.id, true], [child.id, true], [member.id, false]]);
  assert.equal(child.defer_until, null);
  const changes = planItemChange(snapshot, { kind: 'put_item', id: root.id, type: 'action', status: 'completed' }, context(3));
  assert.deepEqual(changes.map(row => [row.after.id, row.after.type, row.after.status]), [
    [root.id, 'action', 'completed'], [child.id, 'action', 'completed'],
  ]);
  assert.throws(() => planItemChange(snapshot, {
    kind: 'post_comment', id: ids[4], item_id: member.id, reply_to: comment.id, text: 'Replies are not part of a Comment',
  }, context(3)), { code: 'invalid_input' });
  assert.throws(() => planItemChange(snapshot, {
    kind: 'put_item', id: root.id, parent_id: member.id,
  }, context(3)), { code: 'cycle' });
  assert.equal(snapshot.comments[0].text, 'Exact\ncontext');
  assert.equal(snapshot.items[1].status, 'on-hold');
});

test('a deferral beyond the due time is reported only when Defer lands after a due time that is set', () => {
  const at = (due, defer) => ({ id: due + ':' + defer, due_at: due, defer_until: defer });
  const warnings = deferBeyondDueWarnings([
    at('2026-01-02T00:00:00.000Z', '2026-01-03T00:00:00.000Z'),
    at('2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z'),
    at('2026-01-02T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
    at(null, '2026-01-03T00:00:00.000Z'),
    at('2026-01-02T00:00:00.000Z', null),
  ]);
  assert.deepEqual(warnings, [{ id: '2026-01-02T00:00:00.000Z:2026-01-03T00:00:00.000Z', due_at: '2026-01-02T00:00:00.000Z' }]);
});

test('an Undo conflicts when a record it changed no longer holds the state the original save left', () => {
  const saved = { id: ids[0], type: 'action', title: 'Saved', revision: 1 };
  const change = [{ table: 'items', before: null, after: saved }];
  assert.equal(itemUndoConflicts({ ...basis, items: [saved] }, change), false);
  assert.equal(itemUndoConflicts({ ...basis, items: [{ ...saved, revision: 2 }] }, change), true);
  assert.equal(itemUndoConflicts({ ...basis, items: [] }, change), true);
});
