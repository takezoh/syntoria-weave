import {test} from 'node:test';
import assert from 'node:assert/strict';
import {actionCallForUser as actionCall} from '../helpers/user-composition.mjs';
import {memoryActionStore} from '../helpers/memory-action-store.mjs';

const fixedId = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

test('query_perspective applies several order_by keys in the written order so a later key decides the ties', async () => {
  const store = memoryActionStore();
  let now = '2026-10-03T00:00:00.000Z', revision = 0, nextId = 1;
  // Every generated identity is injected: Action IDs follow creation order, and the operation ID follows the revision.
  const call = (name, args = {}) => actionCall({store, clock: () => now, newId: () => fixedId(nextId++)}, 'A', name, args);
  const write = (kind, payload) => call('apply_change', {schemaVersion: 2, operationId: fixedId(1000 + revision), expectedRevision: revision++, kind, payload});
  const add = async (title, at, id) => { now = at; nextId = id; const created = await write('add', {title}); return created.result.resolved.actions[0].id; };

  // Delta holds a lower ID than Alpha although Alpha sorts first by title, so an implementation that ignores the
  // second key falls back to the identical Action ID tie-breaker and returns a different order every run.
  const delta = await add('Delta digest', '2026-10-02T00:00:00.000Z', 1);
  const alpha = await add('Alpha digest', '2026-10-02T00:00:00.000Z', 2);
  const older = await add('Charlie digest', '2026-10-01T00:00:00.000Z', 3);

  const composite = await write('perspective_add', {name: 'Reading', query: {order_by: [{field: 'created_at', direction: 'desc'}, {field: 'title', direction: 'asc'}]}, view: 'timeline'});
  const compositeId = composite.result.resolved.perspective.id;
  const queried = await call('query_perspective', {id: compositeId});
  assert.deepEqual(queried.actions.map(action => action.id), [alpha, delta, older], 'created_at desc ties Alpha and Delta, and only the title key separates them');
  assert.equal(queried.perspective.view, 'timeline');
  assert.deepEqual(queried.perspective.query.order_by, [{field: 'created_at', direction: 'desc', nulls: 'last'}, {field: 'title', direction: 'asc', nulls: 'last'}]);

  // Reversing the keys produces a different order from the same data.
  const byTitle = await write('perspective_add', {name: 'By title', query: {order_by: [{field: 'title', direction: 'asc'}, {field: 'created_at', direction: 'desc'}]}});
  assert.deepEqual((await call('query_perspective', {id: byTitle.result.resolved.perspective.id})).actions.map(action => action.id), [alpha, older, delta]);

  // Twin holds the higher ID than First twin although its higher saved order sorts it first, so an implementation
  // that ignores the third key falls back to the ID tie-breaker again.
  nextId = 4;
  const firstTwin = await add('Bravo digest', '2026-10-02T00:00:00.000Z', 4);
  const twin = await add('Bravo digest', '2026-10-02T00:00:00.000Z', 5);
  nextId = 500;
  const three = await write('perspective_add', {name: 'Three keys', query: {order_by: [{field: 'created_at', direction: 'desc'}, {field: 'title', direction: 'asc'}, {field: 'order', direction: 'desc'}]}});
  assert.deepEqual((await call('query_perspective', {id: three.result.resolved.perspective.id})).actions.map(action => action.id), [alpha, twin, firstTwin, delta, older]);
  assert.deepEqual((await call('query_perspective', {id: compositeId})).actions.map(action => action.id), [alpha, firstTwin, twin, delta, older], 'two keys leave the twins tied and the stable ID tie-breaker decides');
});
