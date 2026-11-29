import {test} from 'node:test';
import assert from 'node:assert/strict';
import {actionCallForUser as actionCall} from '../helpers/user-composition.mjs';
import {memoryActionStore} from '../helpers/memory-action-store.mjs';

test('query_perspective applies several order_by keys in the written order, including created_at desc then title asc', async () => {
  const store = memoryActionStore();
  let now = '2026-10-03T00:00:00.000Z', revision = 0;
  const call = (name, args = {}) => actionCall({store, clock: () => now, newId: () => crypto.randomUUID()}, 'A', name, args);
  const write = (kind, payload) => call('apply_change', {schemaVersion: 2, operationId: crypto.randomUUID(), expectedRevision: revision++, kind, payload});
  const add = async (title, at) => { now = at; const created = await write('add', {title}); return created.result.resolved.actions[0].id; };

  const older = await add('Beta digest', '2026-10-01T00:00:00.000Z');
  const zulu = await add('Zulu digest', '2026-10-02T00:00:00.000Z');
  const alpha = await add('Alpha digest', '2026-10-02T00:00:00.000Z');

  // created_at desc leaves the two later Actions tied, so only the later title key separates them.
  const composite = await write('perspective_add', {name: 'Reading', query: {order_by: [{field: 'created_at', direction: 'desc'}, {field: 'title', direction: 'asc'}]}, view: 'timeline'});
  const compositeId = composite.result.resolved.perspective.id;
  const queried = await call('query_perspective', {id: compositeId});
  assert.deepEqual(queried.actions.map(action => action.id), [alpha, zulu, older]);
  assert.equal(queried.perspective.view, 'timeline');
  assert.deepEqual(queried.perspective.query.order_by, [{field: 'created_at', direction: 'desc', nulls: 'last'}, {field: 'title', direction: 'asc', nulls: 'last'}]);

  // Reversing the keys produces a different order from the same data.
  const byTitle = await write('perspective_add', {name: 'By title', query: {order_by: [{field: 'title', direction: 'asc'}, {field: 'created_at', direction: 'desc'}]}});
  assert.deepEqual((await call('query_perspective', {id: byTitle.result.resolved.perspective.id})).actions.map(action => action.id), [alpha, older, zulu]);

  // A third key decides the tie the first two leave: same instant and same title, so saved order decides.
  const twin = await add('Alpha digest', '2026-10-02T00:00:00.000Z');
  const three = await write('perspective_add', {name: 'Three keys', query: {order_by: [{field: 'created_at', direction: 'desc'}, {field: 'title', direction: 'asc'}, {field: 'order', direction: 'desc'}]}});
  assert.deepEqual((await call('query_perspective', {id: three.result.resolved.perspective.id})).actions.map(action => action.id), [twin, alpha, zulu, older]);
  assert.deepEqual((await call('query_perspective', {id: compositeId})).actions.map(action => action.id), [[alpha, twin].sort()[0], [alpha, twin].sort()[1], zulu, older], 'two keys leave the twins tied and the stable ID tie-breaker decides');
});
