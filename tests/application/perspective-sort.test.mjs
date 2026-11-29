import {test} from 'node:test';
import assert from 'node:assert/strict';
import {actionCallForUser as actionCall} from '../helpers/user-composition.mjs';
import {memoryActionStore} from '../helpers/memory-action-store.mjs';
import {createNavigationModel} from '../../lib/ui/model/navigation.ts';

const fixedId = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const navigation = createNavigationModel();
/** The shared UI projection of one saved perspective, evaluated from the same confirmed snapshot the API reads. */
const displayed = (snapshot, perspectiveId) => navigation.present(snapshot, {...navigation.initial(), view: 'perspective', perspectiveId}).actions.map(action => action.id);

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

test('a v1 project filter converts to an equivalent v2 timeline query with the same matches and the same displayed order', async () => {
  const store = memoryActionStore();
  let now = '2026-09-01T00:00:00.000Z', revision = 0, nextId = 0, operations = 0;
  const call = (name, args = {}) => actionCall({store, clock: () => now, newId: () => fixedId(nextId++)}, 'A', name, args);
  const write = (kind, payload) => call('apply_change', {schemaVersion: 2, operationId: fixedId(3000 + operations++), expectedRevision: revision++, kind, payload});
  const addProject = async (name, parentId) => (await write('project_add', {...(parentId ? {parent_id: parentId} : {}), name})).result.resolved.project.id;
  const addAction = async (title, at, projectId, parentId) => {
    now = at;
    const created = await write('add', {title, ...(projectId ? {project_id: projectId} : {}), ...(parentId ? {parent_id: parentId} : {})});
    return created.result.resolved.actions[0].id;
  };

  // A project subtree with completed and dropped work, a child project and nested child Actions, plus an Action in
  // another project and an unassigned one that the filter must never match.
  const home = await addProject('Reading programme'), weekly = await addProject('Weekly digest', home), elsewhere = await addProject('Elsewhere');
  const zulu = await addAction('Zulu digest', '2026-09-02T00:00:00.000Z', home);
  const completed = await addAction('Completed digest', '2026-09-03T00:00:00.000Z', home);
  const dropped = await addAction('Dropped digest', '2026-09-04T00:00:00.000Z', home);
  const alpha = await addAction('Alpha digest', '2026-09-02T00:00:00.000Z', weekly);
  // The tied titles contradict their creation order, so only the title key can put Bravo before Charlie.
  const charlie = await addAction('Charlie digest', '2026-09-05T00:00:00.000Z', weekly, alpha);
  const bravo = await addAction('Bravo digest', '2026-09-05T00:00:00.000Z', weekly, charlie);
  const outside = await addAction('Outside digest', '2026-09-02T00:00:00.000Z', elsewhere);
  const unassigned = await addAction('Unassigned digest', '2026-09-02T00:00:00.000Z', null);
  await write('status', {id: completed, status: 'completed'});
  await write('status', {id: dropped, status: 'dropped'});

  const saved = (await write('perspective_add', {name: 'Reading digest', filter: {project_id: home, include_descendants: true}})).result.resolved.perspective.id;
  const matched = [zulu, completed, dropped, alpha, charlie, bravo].sort();
  const before = await call('query_perspective', {id: saved});
  assert.equal(before.perspective.definition_version, 1, 'the saved perspective starts as a v1 filter');
  assert.deepEqual(before.actions.map(action => action.id).sort(), matched, 'the v1 filter matches every lifecycle state in the project subtree, including the child project and its child Actions');

  const converted = await write('perspective_edit', {id: saved, view: 'timeline', query: {where: {field: 'project_id', op: 'eq', value: home, include_descendants: true}, order_by: [{field: 'created_at', direction: 'desc'}, {field: 'title', direction: 'asc'}]}});
  assert.equal(converted.perspectives[0].definition_version, 2, 'perspective_edit upgrades the definition to v2');
  assert.equal(converted.perspectives[0].view, 'timeline');
  const after = await call('query_perspective', {id: saved});
  assert.deepEqual(after.actions.map(action => action.id).sort(), matched, 'the converted query matches exactly the same Actions');
  assert.deepEqual(after.actions.map(action => action.id), [bravo, charlie, dropped, completed, alpha, zulu], 'the saved order applies created_at desc and then title asc');

  const snapshot = await call('list_actions');
  assert.deepEqual(snapshot.actions.map(action => action.id).filter(id => id === outside || id === unassigned).sort(), [outside, unassigned].sort(), 'the Actions the filter excludes are present in the same snapshot');
  const shown = displayed(snapshot, saved);
  assert.deepEqual([...shown].sort(), matched, 'the shared UI projection displays exactly the matched set');
  assert.deepEqual(shown, after.actions.map(action => action.id), 'the shared UI projection displays the saved order');
  const presented = navigation.present(snapshot, {...navigation.initial(), view: 'perspective', perspectiveId: saved});
  assert.equal(presented.timeline, 'created_at', 'the converted perspective reads as a Timeline dated by the leading date key');
});

test('a second order_by key applies its own nulls placement to the query_perspective order and the shared UI order', async () => {
  const store = memoryActionStore();
  let now = '2026-09-01T00:00:00.000Z', revision = 0, nextId = 0, operations = 0;
  const call = (name, args = {}) => actionCall({store, clock: () => now, newId: () => fixedId(nextId++)}, 'A', name, args);
  const write = (kind, payload) => call('apply_change', {schemaVersion: 2, operationId: fixedId(4000 + operations++), expectedRevision: revision++, kind, payload});
  const addAction = async (title, dueAt) => {
    const created = await write('add', {title});
    const createdId = created.result.resolved.actions[0].id;
    if (dueAt) await write('edit', {id: createdId, due_at: dueAt});
    return createdId;
  };

  // Every row carries the same title, so the first key leaves them equal and only the Due date key can separate them.
  // The first key states no placement of its own, so it normalizes to last and cannot supply the second key's.
  const undated = await addAction('Digest', null);
  const early = await addAction('Digest', '2026-09-02T00:00:00.000Z');
  const late = await addAction('Digest', '2026-09-03T00:00:00.000Z');

  const firstNulls = [{field: 'title', direction: 'asc'}, {field: 'due_at', direction: 'asc', nulls: 'first'}];
  const saved = (await write('perspective_add', {name: 'Reading digest', query: {order_by: firstNulls}})).result.resolved.perspective.id;
  assert.deepEqual((await call('query_perspective', {id: saved})).perspective.query.order_by, [{field: 'title', direction: 'asc', nulls: 'last'}, {field: 'due_at', direction: 'asc', nulls: 'first'}], 'the second key keeps its own nulls placement');
  assert.deepEqual((await call('query_perspective', {id: saved})).actions.map(action => action.id), [undated, early, late], 'nulls first on the second key puts the undated row before the dated ones');
  const firstSnapshot = await call('list_actions');
  assert.deepEqual(displayed(firstSnapshot, saved), [undated, early, late], 'the shared UI projection applies the same second-key placement');

  const lastNulls = [firstNulls[0], {field: 'due_at', direction: 'asc', nulls: 'last'}];
  await write('perspective_edit', {id: saved, query: {order_by: lastNulls}});
  assert.deepEqual((await call('query_perspective', {id: saved})).perspective.query.order_by, [{field: 'title', direction: 'asc', nulls: 'last'}, {field: 'due_at', direction: 'asc', nulls: 'last'}], 'the saved key now states last');
  assert.deepEqual((await call('query_perspective', {id: saved})).actions.map(action => action.id), [early, late, undated], 'switching that key to nulls last moves the undated row after the dated ones');
  const lastSnapshot = await call('list_actions');
  assert.deepEqual(displayed(lastSnapshot, saved), [early, late, undated], 'the shared UI projection follows the switched placement');
});
