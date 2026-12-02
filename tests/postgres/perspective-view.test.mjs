import {test} from 'node:test';
import assert from 'node:assert/strict';
import {postgresFixture} from '../helpers/postgres.mjs';
import {createPostgresActionStore, cursorScope} from '../../lib/adapters/postgres/action-store.ts';
import {issuePrincipal} from '../../lib/server/node/principal.ts';
import {actionCall} from '../../lib/application/action-service.ts';

const now = '2026-10-18T00:00:00.000Z';

test('real PostgreSQL stores, reads, replays, rejects and clears a perspective view and leaves the other saved perspective unchanged', async t => {
  const fixture = await postgresFixture();
  t.after(() => fixture.close());
  const principal = user => issuePrincipal({user, issuer: 'test', subject: user, connectionId: 'test:' + user, clientId: 'test', actorKind: 'client', scopes: ['state:read', 'state:write']});
  const call = (user, name, args = {}) => actionCall({store: createPostgresActionStore(fixture.pool, principal(user)), clock: () => now, newId: () => crypto.randomUUID(), changeCursorScope: async () => cursorScope(user, 'test-epoch')}, name, args);
  const revision = async user => (await call(user, 'list_actions')).revision;
  const write = async (user, kind, payload) => call(user, 'apply_change', {schemaVersion: 2, operationId: crypto.randomUUID(), expectedRevision: await revision(user), kind, payload});
  const storedRow = async (perspectiveId, user = 'view-user') => (await fixture.admin.query('SELECT name, description, view, definition_version, revision FROM state.perspectives WHERE user_id=$1 AND id=$2', [user, perspectiveId])).rows[0] ?? null;
  const storedView = async (perspectiveId, user) => (await storedRow(perspectiveId, user))?.view ?? null;

  const added = await write('view-user', 'perspective_add', {name: 'Reading', query: {order_by: [{field: 'created_at', direction: 'desc'}]}, view: 'timeline'});
  const perspectiveId = added.result.resolved.perspective.id;
  assert.equal(added.perspectives[0].view, 'timeline');
  const row = (await fixture.admin.query('SELECT view, definition_version FROM state.perspectives WHERE user_id=$1 AND id=$2', ['view-user', perspectiveId])).rows[0];
  assert.equal(row.view, 'timeline');
  assert.equal(row.definition_version, 2);
  assert.equal((await call('view-user', 'list_perspectives')).perspectives[0].view, 'timeline');
  assert.equal((await call('view-user', 'query_perspective', {id: perspectiveId})).perspective.view, 'timeline');

  const plain = await write('view-user', 'perspective_add', {name: 'Plain', filter: {}, view: 'list'});
  const plainId = plain.result.resolved.perspective.id;
  assert.equal(Object.hasOwn(plain.perspectives.find(item => item.id === plainId), 'view'), false);
  assert.equal(await storedView(plainId), null);
  const plainRow = await storedRow(plainId);
  // Name and description are lossless JSON text cells, so the saved string keeps its quotes; the view column is plain text.
  assert.deepEqual([plainRow.name, plainRow.description, plainRow.view, plainRow.definition_version], ['"Plain"', '""', null, 1], 'the default list perspective is saved as no view');
  // The column admits only NULL and 'timeline', so the database itself rejects any other view on a direct write.
  await assert.rejects(
    fixture.admin.query('UPDATE state.perspectives SET view=$1 WHERE user_id=$2 AND id=$3', ['calendar', 'view-user', plainId]),
    error => error.code === '23514',
    'a view outside NULL and timeline violates the check constraint'
  );
  assert.equal(await storedView(plainId), null, 'the rejected direct write changes nothing');

  const clearedRequest = {schemaVersion: 2, operationId: crypto.randomUUID(), expectedRevision: await revision('view-user'), kind: 'perspective_edit', payload: {id: perspectiveId, view: 'list'}};
  const cleared = await call('view-user', 'apply_change', clearedRequest);
  assert.equal(Object.hasOwn(cleared.perspectives.find(item => item.id === perspectiveId), 'view'), false);
  assert.equal(cleared.perspectives.find(item => item.id === perspectiveId).definition_version, 2, 'clearing the view keeps the saved definition version');
  assert.equal(await storedView(perspectiveId), null);

  const replay = await call('view-user', 'apply_change', {...clearedRequest});
  assert.equal(replay.revision, cleared.revision, 'an identical replay changes no revision');
  assert.deepEqual(replay.result, cleared.result);
  assert.equal(await storedView(perspectiveId), null);
  await assert.rejects(call('view-user', 'apply_change', {...clearedRequest, payload: {id: perspectiveId, view: 'timeline'}}), error => error.code === 'idempotency_conflict', 'the same operation ID cannot carry a different view');
  assert.equal(await storedView(perspectiveId), null, 'the rejected request writes nothing');

  const undone = await call('view-user', 'undo_change', {schemaVersion: 2, operationId: crypto.randomUUID(), expectedRevision: await revision('view-user'), undoOf: cleared.result.operationId});
  assert.equal(undone.perspectives.find(item => item.id === perspectiveId).view, 'timeline', 'Undo restores the view the operation replaced');
  assert.equal(await storedView(perspectiveId), 'timeline');

  const restored = await write('view-user', 'perspective_edit', {id: perspectiveId, view: 'list', name: 'Reading renamed'});
  const renamedRow = restored.perspectives.find(item => item.id === perspectiveId);
  assert.deepEqual([Object.hasOwn(renamedRow, 'view'), renamedRow.name], [false, 'Reading renamed'], 'a view and name edit applies both');
  assert.equal(await storedView(perspectiveId), null);

  const staleRevision = restored.revision - 1;
  await assert.rejects(call('view-user', 'apply_change', {schemaVersion: 2, operationId: crypto.randomUUID(), expectedRevision: staleRevision, kind: 'perspective_edit', payload: {id: perspectiveId, view: 'timeline'}}), error => error.code === 'conflict', 'a stale revision is rejected');
  assert.equal(await storedView(perspectiveId), null, 'a stale view write changes nothing');

  assert.deepEqual((await call('other-user', 'list_perspectives')).perspectives, [], 'another user does not see the perspective');
  await assert.rejects(call('other-user', 'query_perspective', {id: perspectiveId}), error => error.code === 'not_found');
  await assert.rejects(call('other-user', 'apply_change', {schemaVersion: 2, operationId: crypto.randomUUID(), expectedRevision: await revision('other-user'), kind: 'perspective_edit', payload: {id: perspectiveId, view: 'timeline'}}), error => error.code === 'not_found', 'another user cannot change it');
  assert.equal(await storedView(perspectiveId), null);
  assert.deepEqual(await storedRow(plainId), plainRow, 'clearing, replaying, rejecting, undoing, renaming and another user\'s write never touch the other saved perspective');
});
