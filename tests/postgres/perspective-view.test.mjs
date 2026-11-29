import {test} from 'node:test';
import assert from 'node:assert/strict';
import {postgresFixture} from '../helpers/postgres.mjs';
import {createPostgresActionStore, cursorScope} from '../../lib/adapters/postgres/action-store.ts';
import {issuePrincipal} from '../../lib/server/node/principal.ts';
import {actionCall} from '../../lib/application/action-service.ts';

const now = '2026-10-18T00:00:00.000Z';

test('real PostgreSQL stores, reads, changes and clears a perspective view without touching earlier rows', async t => {
  const fixture = await postgresFixture();
  t.after(() => fixture.close());
  const principal = issuePrincipal({user: 'view-user', issuer: 'test', subject: 'view', connectionId: 'test:view-user', clientId: 'test', actorKind: 'client', scopes: ['state:read', 'state:write']});
  const call = (name, args = {}) => actionCall({store: createPostgresActionStore(fixture.pool, principal), clock: () => now, newId: () => crypto.randomUUID(), changeCursorScope: async () => cursorScope(principal.user, 'test-epoch')}, name, args);
  const write = async (kind, payload) => call('apply_change', {schemaVersion: 2, operationId: crypto.randomUUID(), expectedRevision: (await call('list_actions')).revision, kind, payload});

  const added = await write('perspective_add', {name: 'Reading', query: {order_by: [{field: 'created_at', direction: 'desc'}]}, view: 'timeline'});
  const perspectiveId = added.result.resolved.perspective.id;
  assert.equal(added.perspectives[0].view, 'timeline');
  const row = (await fixture.admin.query('SELECT view, definition_version FROM state.perspectives WHERE user_id=$1 AND id=$2', [principal.user, perspectiveId])).rows[0];
  assert.equal(row.view, 'timeline');
  assert.equal(row.definition_version, 2);
  assert.equal((await call('list_perspectives')).perspectives[0].view, 'timeline');
  assert.equal((await call('query_perspective', {id: perspectiveId})).perspective.view, 'timeline');

  const plain = await write('perspective_add', {name: 'Plain', filter: {}, view: 'list'});
  const plainId = plain.result.resolved.perspective.id;
  assert.equal(Object.hasOwn(plain.perspectives.find(item => item.id === plainId), 'view'), false);
  assert.equal((await fixture.admin.query('SELECT view FROM state.perspectives WHERE user_id=$1 AND id=$2', [principal.user, plainId])).rows[0].view, null);

  const cleared = await write('perspective_edit', {id: perspectiveId, view: 'list'});
  assert.equal(Object.hasOwn(cleared.perspectives.find(item => item.id === perspectiveId), 'view'), false);
  assert.equal(cleared.perspectives.find(item => item.id === perspectiveId).definition_version, 2, 'clearing the view keeps the saved definition version');
  assert.equal((await fixture.admin.query('SELECT view FROM state.perspectives WHERE user_id=$1 AND id=$2', [principal.user, perspectiveId])).rows[0].view, null);

  const undone = await call('undo_change', {schemaVersion: 2, operationId: crypto.randomUUID(), expectedRevision: (await call('list_actions')).revision, undoOf: cleared.result.operationId});
  assert.equal(undone.perspectives.find(item => item.id === perspectiveId).view, 'timeline', 'Undo restores the view the operation replaced');
  assert.equal((await fixture.admin.query('SELECT view FROM state.perspectives WHERE user_id=$1 AND id=$2', [principal.user, perspectiveId])).rows[0].view, 'timeline');

  const restored = await write('perspective_edit', {id: perspectiveId, view: 'list', name: 'Reading renamed'});
  const renamedRow = restored.perspectives.find(item => item.id === perspectiveId);
  assert.deepEqual([Object.hasOwn(renamedRow, 'view'), renamedRow.name], [false, 'Reading renamed'], 'a view and name edit applies both');
  assert.equal((await fixture.admin.query('SELECT view FROM state.perspectives WHERE user_id=$1 AND id=$2', [principal.user, perspectiveId])).rows[0].view, null);
});
