import test from 'node:test';
import assert from 'node:assert/strict';
import {createItemToolClient} from '../../lib/ui/effects/item-client.ts';
import {applyReceiptToRead} from '../../lib/ui/model/item-read.ts';
import {encodeChangeCursor} from '../../lib/domain/cursor-token.ts';
import {createItemWidgetHost, itemRow} from '../helpers/item-widget-host.mjs';

const NOW = '2026-10-03T00:00:00.000Z';
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const op = n => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`;

async function fixture({lose = () => false, head = null, headError = null} = {}) {
  const actions = Array.from({length: 60}, (_, i) => ({id: uuid(100 + i), title: 'Action ' + i, order: i, status: 'active', parent_id: null, project_id: null}));
  actions.push({id: uuid(200), title: 'Parent', order: 100, status: 'active', parent_id: null, project_id: null});
  actions.push({id: uuid(201), title: 'Child 1', order: 1, status: 'active', parent_id: uuid(200), project_id: null});
  actions.push({id: uuid(202), title: 'Child 2', order: 2, status: 'active', parent_id: uuid(200), project_id: null});
  const state = {schemaVersion: 2, revision: 1, projects: [{id: uuid(1), name: 'Project', order: 1}], tags: [{id: uuid(2), name: 'Tag'}, {id: uuid(3), name: 'Tag B'}], perspectives: [], actions};
  const host = await createItemWidgetHost(state);
  const wire = [];
  const requests = [];
  const stub = {request: async (_method, params) => {
    wire.push(params.name);
    requests.push({name: params.name, arguments: params.arguments});
    if (headError && params.name === 'list_items' && params.arguments?.limit === 1)
      return {isError: true, structuredContent: {error: headError}};
    const result = await host.invoke(params.name, params.arguments);
    if (lose(params)) throw Object.assign(new Error('The response was lost.'), {code: 'outcome_unknown'});
    if (head && params.name === 'list_items' && params.arguments?.limit === 1)
      return {...result, structuredContent: head(result.structuredContent)};
    return result;
  }, notify() {}, registerRequestHandler: () => () => {}, subscribe: () => () => {}, subscribeContext: () => () => {}, dispose() {}};
  const call = createItemToolClient(stub, Promise.resolve(), undefined, () => NOW);
  return {host, wire, requests, call};
}

/** Each full read of the Item state requests the Tag catalog exactly once, however the state is paged. */
const fullReads = names => names.filter(name => name === 'list_item_tags').length;
const withoutResult = snapshot => ({...snapshot, result: undefined});

test('an unchanged refresh reads only the head and reprojects the held state', async () => {
  const {wire, requests, call} = await fixture();
  const first = await call('read_items');
  assert.equal(fullReads(wire), 1);
  const before = requests.length;
  const refreshed = await call('read_items');
  assert.deepEqual(requests.slice(before), [{name: 'list_items', arguments: {limit: 1}}]);
  assert.equal(fullReads(wire), 1, 'an unchanged refresh does not read the full snapshot');
  assert.deepEqual(withoutResult(refreshed), withoutResult(first));
});

test('a failed head check surfaces the error without reading the full state', async () => {
  const {wire, call} = await fixture({headError: {code: 'unavailable', message: 'The head could not be checked.'}});
  await call('read_items');
  const reads = fullReads(wire);
  const before = wire.length;
  await assert.rejects(call('read_items'), error => error.code === 'unavailable');
  assert.deepEqual(wire.slice(before), ['list_items']);
  assert.equal(fullReads(wire), reads, 'a failed head check does not fall through to a full read');
});

test('a refresh rereads the whole state when the head revision differs but the cursor matches', async () => {
  const {wire, requests, call} = await fixture({head: result => ({...result, revision: result.revision + 1})});
  await call('read_items');
  const before = requests.length;
  const reads = fullReads(wire);
  await call('read_items');
  assert.equal(fullReads(wire), reads + 1, 'a changed revision forces a full read');
  assert.ok(wire.slice(before).includes('list_item_tags'));
  assert.deepEqual(requests[before], {name: 'list_items', arguments: {limit: 1}});
  assert.ok(requests.slice(before).some(request => request.name === 'list_items' && request.arguments?.limit === 50));
});

test('a refresh rereads the whole state when only the change cursor differs', async () => {
  const {wire, requests, call} = await fixture({head: result => ({...result, change_cursor: encodeChangeCursor('b'.repeat(43), result.revision)})});
  await call('read_items');
  const before = requests.length;
  const reads = fullReads(wire);
  await call('read_items');
  assert.equal(fullReads(wire), reads + 1, 'a changed change cursor forces a full read');
  assert.ok(wire.slice(before).includes('list_item_tags'));
  assert.deepEqual(requests[before], {name: 'list_items', arguments: {limit: 1}});
});

test('a saved edit costs one preview and one apply and yields exactly the state a fresh read returns', async () => {
  const {wire, call} = await fixture();
  let snapshot = await call('read_items');
  assert.equal(fullReads(wire), 1);
  let n = 0;
  const steps = [
    ['edit', {id: uuid(100), title: 'Renamed'}],
    ['action_tag', {id: uuid(101), tag_id: uuid(2), enabled: true}],
    ['action_tag', {id: uuid(101), tag_id: uuid(2), enabled: false}],
    ['action_project', {id: uuid(102), project_id: uuid(1)}],
    ['complete', {id: uuid(200)}],            // completing a parent completes its descendants atomically
    ['reopen', {id: uuid(200)}],
    ['add', {title: 'Created', project_id: uuid(1), tag_ids: [uuid(3)]}],
    ['tag_edit', {id: uuid(3), name: 'Tag renamed'}],
    ['project_edit', {id: uuid(1), name: 'Project renamed'}],
  ];
  for (const [kind, payload] of steps) {
    const before = wire.length;
    const request = {expectedRevision: snapshot.revision, kind, payload};
    await call('preview_change', request);
    snapshot = await call('apply_change', {schemaVersion: 2, operationId: op(++n), ...request});
    assert.deepEqual(wire.slice(before), ['preview_item_change', 'apply_item_change'], kind);
    const fresh = await call('read_items');
    assert.deepEqual(withoutResult(snapshot), withoutResult(fresh), kind + ' parity with a fresh read');
    snapshot = fresh;
  }
  const before = wire.length;
  const undone = await call('undo_change', {operationId: op(++n), expectedRevision: snapshot.revision, undoOf: op(n - 1)});
  assert.deepEqual(wire.slice(before), ['undo_item_change']);
  assert.deepEqual(withoutResult(undone), withoutResult(await call('read_items')), 'undo parity with a fresh read');
});

test('a commit by another client conflicts on the stale revision, keeps the saved state and recovers through the next read', async () => {
  const {host, wire, call} = await fixture();
  const first = await call('read_items');
  await host.commitRows([{table: 'items', before: itemRow({id: uuid(100), title: 'Action 0', order: 0}), after: itemRow({id: uuid(100), title: 'Other device', order: 0, revision: 2})}]);
  const request = {expectedRevision: first.revision, kind: 'edit', payload: {id: uuid(101), title: 'Mine'}};
  // The proposal is planned from the held state, and the server refuses the stale revision before anything is saved.
  await call('preview_change', request).then(() => assert.fail('preview must conflict'), error => assert.equal(error.code, 'revision_conflict'));
  await call('apply_change', {schemaVersion: 2, operationId: op(1), ...request}).then(() => assert.fail('apply must conflict'), error => assert.equal(error.code, 'revision_conflict'));
  const refreshed = await call('read_items');
  assert.equal(refreshed.revision, first.revision + 1);
  assert.equal(refreshed.actions.find(row => row.id === uuid(100)).title, 'Other device');
  assert.equal(refreshed.actions.find(row => row.id === uuid(101)).title, 'Action 1');
  const before = wire.length;
  const saved = await call('apply_change', {schemaVersion: 2, operationId: op(2), expectedRevision: refreshed.revision, kind: 'edit', payload: {id: uuid(101), title: 'Mine'}});
  assert.deepEqual(wire.slice(before), ['apply_item_change']);
  assert.equal(saved.actions.find(row => row.id === uuid(101)).title, 'Mine');
  assert.equal(saved.actions.find(row => row.id === uuid(100)).title, 'Other device');
});

test('a write against a revision other than the held one plans from a fresh read', async () => {
  const {host, wire, call} = await fixture();
  const first = await call('read_items');
  await host.commitRows([{table: 'items', before: itemRow({id: uuid(100), title: 'Action 0', order: 0}), after: itemRow({id: uuid(100), title: 'Other device', order: 0, revision: 2})}]);
  const before = wire.length;
  // The caller already knows the newer head (for example from a notification), so the held state is not the revision it writes against.
  const request = {expectedRevision: first.revision + 1, kind: 'edit', payload: {id: uuid(101), title: 'Mine'}};
  await call('preview_change', request);
  assert.equal(fullReads(wire.slice(before)), 1);
  assert.equal(wire.at(-1), 'preview_item_change');
  const saved = await call('apply_change', {schemaVersion: 2, operationId: op(1), ...request});
  assert.equal(fullReads(wire.slice(before)), 1, 'the apply reuses the state read for the preview');
  assert.equal(saved.revision, first.revision + 2);
  assert.equal(saved.actions.find(row => row.id === uuid(100)).title, 'Other device');
});

test('an undo whose receipt does not directly follow the held revision falls back to one full read', async () => {
  const {host, wire, call} = await fixture();
  let snapshot = await call('read_items');
  snapshot = await call('apply_change', {schemaVersion: 2, operationId: op(1), expectedRevision: snapshot.revision, kind: 'edit', payload: {id: uuid(101), title: 'Mine'}});
  await host.commitRows([{table: 'items', before: itemRow({id: uuid(100), title: 'Action 0', order: 0}), after: itemRow({id: uuid(100), title: 'Other device', order: 0, revision: 3})}]);
  const before = wire.length;
  const undone = await call('undo_change', {operationId: op(2), expectedRevision: snapshot.revision + 1, undoOf: op(1)});
  assert.equal(wire[before], 'undo_item_change');
  assert.equal(fullReads(wire.slice(before)), 1, 'the skipped revision forces exactly one full read');
  assert.equal(undone.revision, snapshot.revision + 2);
  assert.equal(undone.actions.find(row => row.id === uuid(101)).title, 'Action 1');
  assert.equal(undone.actions.find(row => row.id === uuid(100)).title, 'Other device', 'the other writer\'s change is kept');
});

test('a receipt advances a read only when it is the next revision and keeps store key order', () => {
  const item = (id, extra = {}) => ({id, ...extra});
  const read = {revision: 5, items: [item('a'), item('c')], tags: [], assignments: [{item_id: 'a', tag_id: 't2', revision: 1}], perspectives: []};
  const receipt = revision => ({operation_id: 'x', revision, actor: {id: 'o', kind: 'user'}, committed_at: NOW, undo_of: null, changes: [
    {table: 'items', before: null, after: item('b')}, {table: 'items', before: item('c'), after: null},
    {table: 'assignments', before: null, after: {item_id: 'a', tag_id: 't1', revision: 6}},
    {table: 'comments', before: null, after: {id: 'k', item_id: 'a'}},
  ]});
  assert.equal(applyReceiptToRead(read, receipt(7)), null);
  assert.equal(applyReceiptToRead(read, receipt(5)), null);
  const next = applyReceiptToRead(read, receipt(6));
  assert.equal(next.revision, 6);
  assert.deepEqual(next.items.map(row => row.id), ['a', 'b']);
  assert.deepEqual(next.assignments.map(row => row.tag_id), ['t1', 't2']);
  assert.equal(read.revision, 5);
  assert.deepEqual(read.items.map(row => row.id), ['a', 'c']);
});

test('a saved edit advances the change feed head so the next history read includes its receipt', async () => {
  const {call} = await fixture();
  let snapshot = await call('read_items');
  const before = await call('list_recent_changes', {limit: 20});
  snapshot = await call('apply_change', {schemaVersion: 2, operationId: op(1), expectedRevision: snapshot.revision, kind: 'edit', payload: {id: uuid(100), title: 'Renamed'}});
  const after = await call('list_recent_changes', {limit: 20});
  assert.equal(after.head_revision, snapshot.revision);
  assert.ok(after.head_revision > before.head_revision);
  assert.ok(JSON.stringify(after).includes(op(1)), 'the saved operation appears in the feed');
});

test('an apply whose response was lost recovers through a full read and keeps the other writer\'s change', async () => {
  let lost = true;
  const {host, wire, call} = await fixture({lose: params => lost && params.name === 'apply_item_change'});
  const first = await call('read_items');
  const request = {schemaVersion: 2, operationId: op(1), expectedRevision: first.revision, kind: 'edit', payload: {id: uuid(101), title: 'Mine'}};
  await call('apply_change', request).then(() => assert.fail('the lost response must surface'), error => assert.equal(error.code, 'outcome_unknown'));
  lost = false;
  await host.commitRows([{table: 'items', before: itemRow({id: uuid(100), title: 'Action 0', order: 0}), after: itemRow({id: uuid(100), title: 'Other device', order: 0, revision: 3})}]);
  const before = wire.length;
  const replayed = await call('apply_change', request);
  assert.equal(fullReads(wire.slice(before)), 1);
  assert.equal(replayed.actions.find(row => row.id === uuid(101)).title, 'Mine');
  assert.equal(replayed.actions.find(row => row.id === uuid(100)).title, 'Other device');
});

test('an undo resent after its response was lost shows the latest state, not the replayed receipt\'s', async () => {
  let lost = false;
  const {host, wire, call} = await fixture({lose: params => lost && params.name === 'undo_item_change'});
  let snapshot = await call('read_items');
  snapshot = await call('apply_change', {schemaVersion: 2, operationId: op(1), expectedRevision: snapshot.revision, kind: 'edit', payload: {id: uuid(101), title: 'Mine'}});
  const undo = {operationId: op(2), expectedRevision: snapshot.revision, undoOf: op(1)};
  lost = true;
  await call('undo_change', undo).then(() => assert.fail('the lost response must surface'), error => assert.equal(error.code, 'outcome_unknown'));
  lost = false;
  // Another writer commits after the undo, so the replayed receipt is one revision behind the head.
  await host.commitRows([{table: 'items', before: itemRow({id: uuid(100), title: 'Action 0', order: 0}), after: itemRow({id: uuid(100), title: 'Other device', order: 0, revision: 4})}]);
  const before = wire.length;
  const resent = await call('undo_change', undo);
  assert.equal(fullReads(wire.slice(before)), 1);
  assert.equal(resent.revision, snapshot.revision + 2);
  assert.equal(resent.actions.find(row => row.id === uuid(101)).title, 'Action 1');
  assert.equal(resent.actions.find(row => row.id === uuid(100)).title, 'Other device');
});
