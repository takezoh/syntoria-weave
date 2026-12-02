import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createD1ActionStore} from '../helpers/user-composition.mjs';
import {actionCallForUser as actionCall} from '../helpers/user-composition.mjs';
import {memoryActionStore} from '../helpers/memory-action-store.mjs';
import {sqliteFixture} from '../helpers/sqlite-d1.mjs';

const now = '2026-10-04T00:00:00.000Z';
const fixedId = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const reading = {name: 'Reading', query: {where: {field: 'status', op: 'in', values: ['active', 'completed']}, order_by: [{field: 'created_at', direction: 'desc'}]}};

/** The two stores that persist a perspective view, with fixed generated IDs so every request is reproducible. */
function adapterStore(adapter, t) {
  const fixture = adapter === 'memory' ? null : sqliteFixture();
  if (fixture) t.after(() => fixture.sql.close());
  const store = fixture ? createD1ActionStore(fixture.db) : memoryActionStore();
  let generated = 0, operations = 0;
  const call = (user, name, args = {}) => actionCall({store, clock: () => now, newId: () => fixedId(++generated)}, user, name, args);
  const revision = async user => (await store.readSnapshot(user)).revision;
  const write = async (user, kind, payload, operationId, expectedRevision) => call(user, 'apply_change', {schemaVersion: 2, operationId: operationId ?? fixedId(500 + ++operations), expectedRevision: expectedRevision ?? await revision(user), kind, payload});
  const savedView = (perspectiveId, user = 'A') => {
    if (fixture) return fixture.sql.prepare('SELECT view FROM perspectives WHERE owner=? AND id=?').get(user, perspectiveId)?.view ?? null;
    return (store.readSnapshot(user)).then(snapshot => snapshot.perspectives.find(row => row.id === perspectiveId)?.view ?? null);
  };
  return {fixture, store, call, revision, write, savedView};
}

for (const adapter of ['memory', 'SQLite D1']) {
  test(`${adapter} stores a timeline view, reads it back, clears it to the default list and Undo restores it`, async t => {
    const {call, revision, write, savedView} = adapterStore(adapter, t);

    const created = await write('A', 'perspective_add', {...reading, view: 'timeline'});
    const perspectiveId = created.result.resolved.perspective.id;
    assert.equal(created.perspectives[0].view, 'timeline');
    assert.equal((await call('A', 'list_perspectives')).perspectives[0].view, 'timeline');
    assert.equal((await call('A', 'query_perspective', {id: perspectiveId})).perspective.view, 'timeline');
    assert.equal(await savedView(perspectiveId), 'timeline');

    const listed = await write('A', 'perspective_add', {name: 'Plain', filter: {}, view: 'list'});
    assert.equal(Object.hasOwn(listed.perspectives.find(row => row.name === 'Plain'), 'view'), false, 'list is stored as no member');

    const cleared = await write('A', 'perspective_edit', {id: perspectiveId, view: 'list'});
    assert.equal(Object.hasOwn(cleared.perspectives.find(row => row.id === perspectiveId), 'view'), false);
    assert.equal(await savedView(perspectiveId), null);

    const undone = await call('A', 'undo_change', {schemaVersion: 2, operationId: fixedId(900), expectedRevision: await revision('A'), undoOf: cleared.result.operationId});
    assert.equal(undone.perspectives.find(row => row.id === perspectiveId).view, 'timeline', 'Undo restores the view the operation replaced');
    assert.equal(await savedView(perspectiveId), 'timeline');
  });

  test(`${adapter} replays a view write with the same operation ID and rejects a different view under it`, async t => {
    const {call, revision, write, savedView} = adapterStore(adapter, t);

    const created = await write('A', 'perspective_add', {...reading, view: 'timeline'});
    const perspectiveId = created.result.resolved.perspective.id;
    const args = {schemaVersion: 2, operationId: fixedId(300), expectedRevision: await revision('A'), kind: 'perspective_edit', payload: {id: perspectiveId, view: 'list'}};
    const cleared = await call('A', 'apply_change', args);
    assert.equal(cleared.revision, 2);
    assert.equal(Object.hasOwn(cleared.perspectives.find(row => row.id === perspectiveId), 'view'), false);

    const replay = await call('A', 'apply_change', {...args});
    assert.equal(replay.revision, 2, 'an identical replay changes no revision');
    assert.deepEqual(replay.result, cleared.result, 'an identical replay returns the saved result');
    assert.equal(Object.hasOwn(replay.perspectives.find(row => row.id === perspectiveId), 'view'), false);
    assert.equal((await call('A', 'operation_status', {operationId: args.operationId})).status, 'applied');

    await assert.rejects(call('A', 'apply_change', {...args, payload: {id: perspectiveId, view: 'timeline'}}), error => error.code === 'idempotency_conflict', 'the same operation ID cannot carry a different view');
    assert.equal(await savedView(perspectiveId), null, 'the rejected request writes nothing');
  });

  test(`${adapter} rejects a stale revision for a view write and keeps the perspective out of another user`, async t => {
    const {call, revision, write, savedView} = adapterStore(adapter, t);

    const created = await write('A', 'perspective_add', {...reading, view: 'timeline'});
    const perspectiveId = created.result.resolved.perspective.id;
    await assert.rejects(write('A', 'perspective_edit', {id: perspectiveId, view: 'list'}, fixedId(310), 0), error => error.code === 'conflict', 'the write must name the current revision');
    assert.equal(await savedView(perspectiveId), 'timeline', 'a stale view write changes nothing');

    assert.deepEqual((await call('B', 'list_perspectives')).perspectives, [], 'another user does not see the perspective');
    await assert.rejects(call('B', 'query_perspective', {id: perspectiveId}), error => error.code === 'not_found');
    await assert.rejects(call('B', 'apply_change', {schemaVersion: 2, operationId: fixedId(320), expectedRevision: await revision('B'), kind: 'perspective_edit', payload: {id: perspectiveId, view: 'list'}}), error => error.code === 'not_found', 'another user cannot change it');
    assert.equal(await savedView(perspectiveId), 'timeline');
  });
}

test('SQLite view migration only adds a nullable column and leaves saved rows and receipts unchanged', async t => {
  const fixture = sqliteFixture({beforePerspectiveViewMigration: true});
  t.after(() => fixture.sql.close());
  const {sql} = fixture;
  const perspective = crypto.randomUUID(), operation = crypto.randomUUID();
  const row = {id: perspective, name: 'Existing', description: ' exact ', filter: '{}', definition_version: 1, revision: 1, created_at: now, updated_at: now};
  const delta = {actions: [], projects: [], tags: [], action_tags: [], perspectives: [{before: null, after: row}]};
  sql.prepare('INSERT INTO perspectives(owner,id,name,filter,definition_version,revision,created_at,updated_at,description) VALUES(?,?,?,?,?,?,?,?,?)').run('A', perspective, row.name, row.filter, row.definition_version, row.revision, row.created_at, row.updated_at, row.description);
  sql.prepare('INSERT INTO operations VALUES(?,?,?,?,?,?,?,?,?)').run('A', operation, 'exact request bytes', '{}', JSON.stringify(delta), 0, 1, null, now);
  const before = sql.prepare('SELECT * FROM perspectives').all().map(saved => ({...saved})), receipt = sql.prepare('SELECT * FROM operations').get();

  sql.exec(readFileSync('drizzle/0019_perspective_view.sql', 'utf8'));
  const columns = sql.prepare('PRAGMA table_info(perspectives)').all().map(column => column.name);
  assert.equal(columns.includes('view'), true);
  assert.equal(sql.prepare('PRAGMA table_info(perspectives)').all().find(column => column.name === 'view').notnull, 0);
  assert.deepEqual(sql.prepare('SELECT owner,id,name,description,filter,definition_version,revision,created_at,updated_at FROM perspectives').all().map(saved => ({...saved})), before);
  assert.equal(sql.prepare('SELECT view FROM perspectives').get().view, null);
  assert.equal(sql.prepare('SELECT delta FROM operations').get().delta, receipt.delta);

  const store = createD1ActionStore(fixture.db);
  const snapshot = await store.readSnapshot('A');
  assert.equal(Object.hasOwn(snapshot.perspectives[0], 'view'), false, 'a row saved before the view exists keeps the default list');
  const edited = await actionCall({store, clock: () => now, newId: () => crypto.randomUUID()}, 'A', 'apply_change', {schemaVersion: 2, operationId: crypto.randomUUID(), expectedRevision: snapshot.revision, kind: 'perspective_edit', payload: {id: perspective, view: 'timeline'}});
  assert.equal(edited.perspectives[0].view, 'timeline');
  assert.equal((await store.readSnapshot('A')).perspectives[0].view, 'timeline');
});
