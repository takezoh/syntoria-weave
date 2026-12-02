import test from 'node:test';
import assert from 'node:assert/strict';
import {ActionError, canonical, change, validateGraph} from '../../lib/domain/core.ts';
import {delta, listPerspectives, preview, queryPerspective, response, undo, validateDelta} from '../../lib/domain/operations.ts';
import {persistedPerspective} from '../../lib/domain/persisted-dto.ts';

const now = '2026-10-03T00:00:00.000Z';
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const base = () => ({revision: 0, actions: [], projects: [], tags: [], action_tags: [], perspectives: [], catalog_identity_ledger: []});
const apply = (s, kind, payload) => ({...change(s, {kind, payload}, now), revision: s.revision + 1});
const code = async fn => {
  try { await fn(); } catch (error) { return error instanceof ActionError ? error.code : error.message; }
  return 'fulfilled';
};

test('view is optional, defaults to list and rejects any value other than list or timeline', async () => {
  const empty = base();
  assert.equal(await code(() => apply(empty, 'perspective_add', {id: id(1), name: 'Typo', filter: {}, view: 'timeline-view'})), 'invalid_input');
  assert.equal(await code(() => apply(empty, 'perspective_add', {id: id(1), name: 'Number', filter: {}, view: 1})), 'invalid_input');
  assert.equal(await code(() => apply(empty, 'perspective_add', {id: id(1), name: 'Null', query: {}, view: null})), 'invalid_input');
  const added = apply(empty, 'perspective_add', {id: id(1), name: 'Reading', query: {}, view: 'timeline'});
  assert.equal(added.perspectives[0].view, 'timeline');
  for (const [n, view] of [[2, 'list'], [3, undefined]]) {
    const other = apply(empty, 'perspective_add', {id: id(n), name: 'List ' + n, filter: {}, ...(view ? {view} : {})});
    assert.equal(Object.hasOwn(other.perspectives[0], 'view'), false, String(view));
    assert.equal(canonical(other.perspectives[0]), canonical({...other.perspectives[0]}));
  }
});

test('perspective_edit changes only the view, preserves an omitted view and clears it back to the default list', async () => {
  const added = apply(base(), 'perspective_add', {id: id(1), name: 'Reading', query: {}, view: 'timeline'});
  const edited = apply(added, 'perspective_edit', {id: id(1), name: 'Reading renamed'});
  assert.equal(edited.perspectives[0].view, 'timeline');
  assert.equal(edited.perspectives[0].revision, 2);
  const renamedAndViewed = apply(apply(added, 'perspective_edit', {id: id(1), name: 'Renamed'}), 'perspective_edit', {id: id(1), view: 'list'});
  assert.equal(Object.hasOwn(renamedAndViewed.perspectives[0], 'view'), false);
  assert.equal(renamedAndViewed.perspectives[0].name, 'Renamed');
  const v2 = apply(renamedAndViewed, 'perspective_edit', {id: id(1), query: {order_by: [{field: 'created_at', direction: 'desc'}]}, view: 'timeline'});
  assert.equal(v2.perspectives[0].view, 'timeline');
  assert.deepEqual(v2.perspectives[0].query.order_by, [{field: 'created_at', direction: 'desc', nulls: 'last'}]);
  const withoutView = apply(v2, 'perspective_edit', {id: id(1), query: {}});
  assert.equal(withoutView.perspectives[0].view, 'timeline', 'a definition edit keeps the saved view');
  const metadataOnly = apply(withoutView, 'perspective_edit', {id: id(1), description: 'context'});
  assert.equal(metadataOnly.perspectives[0].view, 'timeline');
  assert.equal(await code(() => apply(added, 'perspective_edit', {id: id(1), view: 'grid'})), 'invalid_input');
  assert.equal(await code(() => apply(added, 'perspective_edit', {id: id(1)})), 'invalid_input');
});

test('current schema rejects a stored view outside the list/timeline contract without mutating the snapshot', () => {
  const added = apply(base(), 'perspective_add', {id: id(1), name: 'Reading', query: {}, view: 'timeline'});
  const invalid = structuredClone(added);
  invalid.perspectives[0].view = 'list';
  const frozen = Object.freeze(structuredClone(invalid));
  assert.throws(() => validateGraph(frozen), error => error.code === 'invalid_state');
  assert.throws(() => persistedPerspective({...added.perspectives[0], view: 'grid'}), error => error.code === 'invalid_state');
  assert.equal(persistedPerspective({...added.perspectives[0]}).view, 'timeline');
  assert.equal(Object.hasOwn(persistedPerspective({...added.perspectives[0], view: null}), 'view'), false);
});

test('receipts written before view existed still replay, diff and undo', () => {
  const added = apply(base(), 'perspective_add', {id: id(1), name: 'Legacy list', filter: {}});
  const before = added.perspectives[0];
  const after = {...before, name: 'Legacy renamed', revision: 2, updated_at: now};
  const legacyDelta = {perspectives: [{before, after}], actions: [], projects: [], tags: [], action_tags: []};
  validateDelta(legacyDelta);
  const renamed = {...added, revision: 2, perspectives: [after], catalog_identity_ledger: [{kind: 'perspective', identity: id(1), revision: 2}]};
  validateGraph(renamed);
  const undone = undo(renamed, legacyDelta, now, 2);
  assert.equal(undone.perspectives[0].name, 'Legacy list');
  assert.equal(Object.hasOwn(undone.perspectives[0], 'view'), false);
  assert.deepEqual(response(added, now).perspectives, [before]);
  assert.deepEqual(listPerspectives(added, now).perspectives, [before]);
});

test('view appears in every read, preview and change response that reports the perspective', async () => {
  const added = apply(base(), 'perspective_add', {id: id(1), name: 'Reading', query: {order_by: [{field: 'created_at', direction: 'desc'}]}, view: 'timeline'});
  const withAction = apply(added, 'add', {id: id(10), title: 'Digest'});
  assert.equal(response(withAction, now).perspectives[0].view, 'timeline');
  assert.equal(listPerspectives(withAction, now).perspectives[0].view, 'timeline');
  assert.equal(queryPerspective(withAction, now, id(1)).perspective.view, 'timeline');
  const previewed = preview(withAction, {kind: 'perspective_edit', payload: {id: id(1), view: 'list'}}, now);
  assert.deepEqual(previewed.affected_perspectives.map(row => [row.before.view, Object.hasOwn(row.after, 'view')]), [['timeline', false]]);
  assert.deepEqual(delta(withAction, apply(withAction, 'perspective_edit', {id: id(1), view: 'list'})).perspectives.map(row => [row.before.view, row.after.view]), [['timeline', undefined]]);
});
