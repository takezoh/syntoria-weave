import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createD1ActionStore} from '../helpers/user-composition.mjs';
import {actionCallForUser as actionCall} from '../helpers/user-composition.mjs';
import {memoryActionStore} from '../helpers/memory-action-store.mjs';
import {sqliteFixture} from '../helpers/sqlite-d1.mjs';

const now = '2026-10-04T00:00:00.000Z';

for (const adapter of ['memory', 'SQLite D1']) test(adapter + ' persists a timeline view, clears it to the default list and keeps replay, Undo and user scope', async t => {
  const fixture = adapter === 'memory' ? null : sqliteFixture();
  if (fixture) t.after(() => fixture.sql.close());
  const store = fixture ? createD1ActionStore(fixture.db) : memoryActionStore();
  const write = (user, kind, payload) => actionCall({store, clock: () => now, newId: () => crypto.randomUUID()}, user, 'apply_change', {schemaVersion: 2, operationId: crypto.randomUUID(), expectedRevision: 0, kind, payload});
  const revision = user => store.readSnapshot(user).then(snapshot => snapshot.revision);

  const created = await write('A', 'perspective_add', {name: 'Reading', query: {where: {field: 'status', op: 'in', values: ['active', 'completed']}, order_by: [{field: 'created_at', direction: 'desc'}]}, view: 'timeline'});
  const perspectiveId = created.result.resolved.perspective.id;
  assert.equal(created.perspectives[0].view, 'timeline');
  assert.equal((await actionCall({store, clock: () => now, newId: () => crypto.randomUUID()}, 'A', 'list_perspectives', {})).perspectives[0].view, 'timeline');
  assert.equal((await actionCall({store, clock: () => now, newId: () => crypto.randomUUID()}, 'A', 'query_perspective', {id: perspectiveId})).perspective.view, 'timeline');

  const listed = await actionCall({store, clock: () => now, newId: () => crypto.randomUUID()}, 'A', 'apply_change', {schemaVersion: 2, operationId: crypto.randomUUID(), expectedRevision: await revision('A'), kind: 'perspective_add', payload: {name: 'Plain', filter: {}, view: 'list'}});
  assert.equal(Object.hasOwn(listed.perspectives.find(row => row.name === 'Plain'), 'view'), false);

  const cleared = await actionCall({store, clock: () => now, newId: () => crypto.randomUUID()}, 'A', 'apply_change', {schemaVersion: 2, operationId: crypto.randomUUID(), expectedRevision: await revision('A'), kind: 'perspective_edit', payload: {id: perspectiveId, view: 'list'}});
  const clearedRow = cleared.perspectives.find(row => row.id === perspectiveId);
  assert.equal(Object.hasOwn(clearedRow, 'view'), false);
  assert.equal(Object.hasOwn((await store.readSnapshot('A')).perspectives.find(row => row.id === perspectiveId), 'view'), false);

  const undone = await actionCall({store, clock: () => now, newId: () => crypto.randomUUID()}, 'A', 'undo_change', {schemaVersion: 2, operationId: crypto.randomUUID(), expectedRevision: await revision('A'), undoOf: cleared.result.operationId});
  assert.equal(undone.perspectives.find(row => row.id === perspectiveId).view, 'timeline', 'Undo restores the earlier timeline view');
  assert.equal((await store.readSnapshot('A')).perspectives.find(row => row.id === perspectiveId).view, 'timeline');
});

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
