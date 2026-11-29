import {test} from 'node:test';
import assert from 'node:assert/strict';
import {actionCallForUser as actionCall} from '../helpers/user-composition.mjs';
import {memoryActionStore} from '../helpers/memory-action-store.mjs';

const fixedId = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

test('query_perspective applies several order_by keys in the written order so a later key decides the ties', async () => {
  const store = memoryActionStore();
  let now = '2026-10-03T00:00:00.000Z', revision = 0, nextId = 0;
  // Every generated identity is injected: Action IDs come from 1, Perspective IDs from 101, and the operation ID
  // follows the revision, so no entity kind can take an identity another one already holds.
  const call = (name, args = {}) => actionCall({store, clock: () => now, newId: () => fixedId(nextId++)}, 'A', name, args);
  const write = (kind, payload) => call('apply_change', {schemaVersion: 2, operationId: fixedId(1000 + revision), expectedRevision: revision++, kind, payload});
  const add = async (title, at, id) => { now = at; nextId = id; const created = await write('add', {title}); const createdId = created.result.resolved.actions[0].id; assert.equal(createdId, fixedId(id), 'the injected Action ID is the one assigned'); return createdId; };
  const addView = async (payload, id) => { nextId = id; const created = await write('perspective_add', payload); const createdId = created.result.resolved.perspective.id; assert.equal(createdId, fixedId(id), 'the injected Perspective ID is the one assigned'); return createdId; };

  // Delta holds a lower ID than Alpha although Alpha sorts first by title, so an implementation that ignores the
  // second key falls back to the identical Action ID tie-breaker and returns a different order every run.
  const delta = await add('Delta digest', '2026-10-02T00:00:00.000Z', 1);
  const alpha = await add('Alpha digest', '2026-10-02T00:00:00.000Z', 2);
  const older = await add('Charlie digest', '2026-10-01T00:00:00.000Z', 3);

  const compositeId = await addView({name: 'Reading', query: {order_by: [{field: 'created_at', direction: 'desc'}, {field: 'title', direction: 'asc'}]}, view: 'timeline'}, 101);
  const queried = await call('query_perspective', {id: compositeId});
  assert.deepEqual(queried.actions.map(action => action.id), [alpha, delta, older], 'created_at desc ties Alpha and Delta, and only the title key separates them');
  assert.equal(queried.perspective.view, 'timeline');
  assert.deepEqual(queried.perspective.query.order_by, [{field: 'created_at', direction: 'desc', nulls: 'last'}, {field: 'title', direction: 'asc', nulls: 'last'}]);

  // Reversing the keys produces a different order from the same data.
  const byTitleId = await addView({name: 'By title', query: {order_by: [{field: 'title', direction: 'asc'}, {field: 'created_at', direction: 'desc'}]}}, 102);
  assert.deepEqual((await call('query_perspective', {id: byTitleId})).actions.map(action => action.id), [alpha, older, delta]);

  // Twin holds the higher ID than First twin although its higher saved order sorts it first, so an implementation
  // that ignores the third key falls back to the ID tie-breaker again.
  const firstTwin = await add('Bravo digest', '2026-10-02T00:00:00.000Z', 4);
  const twin = await add('Bravo digest', '2026-10-02T00:00:00.000Z', 5);
  const threeId = await addView({name: 'Three keys', query: {order_by: [{field: 'created_at', direction: 'desc'}, {field: 'title', direction: 'asc'}, {field: 'order', direction: 'desc'}]}}, 103);
  assert.deepEqual((await call('query_perspective', {id: threeId})).actions.map(action => action.id), [alpha, twin, firstTwin, delta, older]);
  assert.deepEqual((await call('query_perspective', {id: compositeId})).actions.map(action => action.id), [alpha, firstTwin, twin, delta, older], 'two keys leave the twins tied and the stable ID tie-breaker decides');
});
