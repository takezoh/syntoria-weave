import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, copyFile, readdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {postgresFixture} from '../helpers/postgres.mjs';
import {createPostgresActionStore, cursorScope} from '../../lib/adapters/postgres/action-store.ts';
import {migrate, grantRuntime, checkRuntime} from '../../lib/adapters/postgres/migrations.ts';
import {issuePrincipal} from '../../lib/server/node/principal.ts';
import {actionCall} from '../../lib/application/action-service.ts';

const user = 'view-migration-user';
const now = '2026-11-20T09:00:00.000Z';
const principal = issuePrincipal({user, issuer: 'test', subject: user, connectionId: 'test:' + user, clientId: 'client-migration', actorKind: 'client', scopes: ['state:read', 'state:write']});

// The database the 0015 release left behind: two saved perspectives, the three operations that wrote
// them, and the identity markers those operations recorded. No row, receipt or delta carries a view.
const filterPerspectiveId = '00000000-0000-4000-8000-000000000101';
const queryPerspectiveId = '00000000-0000-4000-8000-000000000102';
const addOperationId = '00000000-0000-4000-8000-000000000201';
const queryAddOperationId = '00000000-0000-4000-8000-000000000202';
const editOperationId = '00000000-0000-4000-8000-000000000203';
const firstInstant = '2026-10-01T09:00:00.000Z';
const secondInstant = '2026-10-02T09:00:00.000Z';
const thirdInstant = '2026-10-03T09:00:00.000Z';

// A saved filter perspective (definition version 1) as the add wrote it and as the edit left it.
const filterBefore = {id: filterPerspectiveId, name: 'Flagged reading', description: 'Filter view', filter: {flagged: true}, definition_version: 1, revision: 1, created_at: firstInstant, updated_at: firstInstant};
const filterAfter = {id: filterPerspectiveId, name: 'Flagged reading v2', description: 'Filter view, renamed', filter: {flagged: true}, definition_version: 1, revision: 3, created_at: firstInstant, updated_at: thirdInstant};
// A saved query perspective (definition version 2) in the normalized form the store persists.
const queryAfter = {id: queryPerspectiveId, name: 'Newest first', description: 'Query view', query: {order_by: [{field: 'created_at', direction: 'desc', nulls: 'last'}]}, definition_version: 2, revision: 2, created_at: secondInstant, updated_at: secondInstant};

const emptyDelta = {actions: [], projects: [], tags: [], action_tags: []};
const addDelta = {...emptyDelta, perspectives: [{before: null, after: filterBefore}]};
const editDelta = {...emptyDelta, perspectives: [{before: filterBefore, after: filterAfter}]};
const queryAddDelta = {...emptyDelta, perspectives: [{before: null, after: queryAfter}]};
const addResult = {operationId: addOperationId, revision: 1, changedIds: [], resolved: {perspective: {id: filterPerspectiveId}}};
const editResult = {operationId: editOperationId, revision: 3, changedIds: []};
const queryAddResult = {operationId: queryAddOperationId, revision: 2, changedIds: [], resolved: {perspective: {id: queryPerspectiveId}}};

// The requests those operations carried, and the canonical payload rows they stored: the tool name and
// the caller's arguments with sorted keys. No payload carries a view, which did not exist then.
const addRequest = {schemaVersion: 2, operationId: addOperationId, expectedRevision: 0, kind: 'perspective_add', payload: {name: 'Flagged reading', description: 'Filter view', filter: {flagged: true}}};
const addCanonicalPayload = '{"args":{"expectedRevision":0,"kind":"perspective_add","operationId":"' + addOperationId + '","payload":{"description":"Filter view","filter":{"flagged":true},"name":"Flagged reading"},"schemaVersion":2},"name":"apply_change"}';
const queryAddRequest = {schemaVersion: 2, operationId: queryAddOperationId, expectedRevision: 1, kind: 'perspective_add', payload: {name: 'Newest first', description: 'Query view', query: {order_by: [{field: 'created_at', direction: 'desc', nulls: 'last'}]}}};
const queryAddCanonicalPayload = '{"args":{"expectedRevision":1,"kind":"perspective_add","operationId":"' + queryAddOperationId + '","payload":{"description":"Query view","name":"Newest first","query":{"order_by":[{"direction":"desc","field":"created_at","nulls":"last"}]}},"schemaVersion":2},"name":"apply_change"}';
const editRequest = {schemaVersion: 2, operationId: editOperationId, expectedRevision: 2, kind: 'perspective_edit', payload: {id: filterPerspectiveId, name: 'Flagged reading v2', description: 'Filter view, renamed'}};
const editCanonicalPayload = '{"args":{"expectedRevision":2,"kind":"perspective_edit","operationId":"' + editOperationId + '","payload":{"description":"Filter view, renamed","id":"' + filterPerspectiveId + '","name":"Flagged reading v2"},"schemaVersion":2},"name":"apply_change"}';

const byId = rows => [...rows].sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
const stored = value => JSON.stringify(value);

/** A database migrated to the 0015 set, holding the rows that release wrote, and the operations on it. */
async function legacyDatabase(t) {
  const directory = await mkdtemp(join(tmpdir(), 'action-perspective-view-migration-'));
  const files = (await readdir('db/postgres/migrations')).filter(name => name < '0016');
  assert(files.includes('0015_shared_ai_actor.mjs'), 'the pre-0016 migration set keeps its JavaScript companion');
  for (const file of files) await copyFile(join('db/postgres/migrations', file), join(directory, file));
  const f = await postgresFixture({migrations: directory});
  t.after(async () => { await f.close(); await rm(directory, {recursive: true, force: true}); });
  // Name and description are lossless JSON text cells; the saved filter or query is the canonical JSON text.
  await f.admin.query('INSERT INTO state.perspectives(user_id,id,name,description,filter,definition_version,revision,created_at,updated_at) VALUES($1,$2,$3,$4,$5,1,$6,$7,$8),($1,$9,$10,$11,$12,2,$13,$14,$15)', [
    user,
    filterAfter.id, stored(filterAfter.name), stored(filterAfter.description), stored(filterAfter.filter), filterAfter.revision, filterAfter.created_at, filterAfter.updated_at,
    queryAfter.id, stored(queryAfter.name), stored(queryAfter.description), stored(queryAfter.query), queryAfter.revision, queryAfter.created_at, queryAfter.updated_at,
  ]);
  const receipt = async (operationId, canonicalPayload, result, delta, before, after, createdAt) => f.admin.query(
    'INSERT INTO state.operations(user_id,operation_id,canonical_payload,result,delta,revision_before,revision_after,undo_of,created_at,client_id,actor_kind,summary) VALUES($1,$2,$3,$4,$5,$6,$7,NULL,$8,$9,$10,NULL)',
    [user, operationId, canonicalPayload, stored(result), stored(delta), before, after, createdAt, 'client-migration', 'client'],
  );
  await receipt(addOperationId, addCanonicalPayload, addResult, addDelta, 0, 1, firstInstant);
  await receipt(queryAddOperationId, queryAddCanonicalPayload, queryAddResult, queryAddDelta, 1, 2, secondInstant);
  await receipt(editOperationId, editCanonicalPayload, editResult, editDelta, 2, 3, thirdInstant);
  // Each catalog operation records the revision that last touched the identity.
  await f.admin.query("INSERT INTO state.catalog_identity_ledger(user_id,kind,identity,revision) VALUES($1,'perspective',$2,3),($1,'perspective',$3,2)", [user, filterPerspectiveId, queryPerspectiveId]);
  const perspectiveRows = async () => (await f.admin.query('SELECT user_id,id,name,description,filter,definition_version,revision,created_at,updated_at FROM state.perspectives ORDER BY id')).rows;
  const operationRows = async () => (await f.admin.query('SELECT user_id,operation_id,canonical_payload,result,delta,revision_before,revision_after,undo_of,created_at,client_id,actor_kind,summary FROM state.operations ORDER BY revision_after')).rows;
  const ledgerRows = async () => (await f.admin.query('SELECT user_id,kind,identity,revision FROM state.catalog_identity_ledger ORDER BY identity')).rows;
  const views = async () => (await f.admin.query('SELECT id,view FROM state.perspectives ORDER BY id')).rows;
  const before = {perspectives: await perspectiveRows(), operations: await operationRows(), ledger: await ledgerRows()};
  const call = (name, args = {}) => actionCall({store: createPostgresActionStore(f.pool, principal), clock: () => now, newId: () => crypto.randomUUID(), changeCursorScope: async () => cursorScope(user, 'test-epoch')}, name, args);
  return {f, before, call, perspectiveRows, operationRows, ledgerRows, views, async migrateForward() {
    await migrate(f.admin, resolve('db/postgres/migrations'));
    await migrate(f.admin, resolve('db/postgres/migrations'));
    await grantRuntime(f.admin, 'action_runtime');
    await checkRuntime(f.pool);
  }};
}

test('applying 0016 keeps the perspective rows and receipts written before it and reads them as the default list view', async t => {
  const {f, before, call, perspectiveRows, operationRows, ledgerRows, views, migrateForward} = await legacyDatabase(t);
  await migrateForward();
  assert.deepEqual(await perspectiveRows(), before.perspectives, 'applying the current migrations rewrites no saved perspective column');
  assert.deepEqual(await operationRows(), before.operations, 'the receipt of every operation written before 0016 is unchanged');
  assert.deepEqual(await ledgerRows(), before.ledger, 'the identity markers those operations wrote are unchanged');
  assert.deepEqual(await views(), [{id: filterPerspectiveId, view: null}, {id: queryPerspectiveId, view: null}], 'the added view column stays NULL for both saved rows');

  const snapshot = await createPostgresActionStore(f.pool, principal).readSnapshot();
  assert.equal(snapshot.revision, 3);
  assert.deepEqual(byId(snapshot.perspectives), byId([filterAfter, queryAfter]), 'readSnapshot returns the saved rows with no view member');

  const listed = await call('list_perspectives');
  assert.equal(listed.revision, 3);
  assert.deepEqual(byId(listed.perspectives), byId([filterAfter, queryAfter]), 'list_perspectives returns the saved rows with no view member');
  assert.deepEqual(listed.perspectives.filter(row => Object.hasOwn(row, 'view')), [], 'no saved perspective reports a view');

  const filtered = await call('query_perspective', {id: filterPerspectiveId});
  assert.deepEqual(filtered.perspective, filterAfter, 'query_perspective returns the filter perspective with no view member');
  const queried = await call('query_perspective', {id: queryPerspectiveId});
  assert.deepEqual(queried.perspective, queryAfter, 'query_perspective returns the query perspective with no view member');
  assert.deepEqual([filtered.actions, queried.actions], [[], []], 'the saved definitions still evaluate against the unchanged data');
});

test('a receipt written before 0016 replays its recorded result and its operation can still be undone', async t => {
  const {f, before, call, perspectiveRows, operationRows, views, migrateForward} = await legacyDatabase(t);
  await migrateForward();

  const replayedAdd = await call('apply_change', addRequest);
  assert.equal(replayedAdd.revision, 3, 'a replay changes no revision');
  assert.deepEqual(replayedAdd.result, addResult, 'the replay returns the recorded result of the add, not a recomputed one');
  assert.deepEqual(byId(replayedAdd.perspectives), byId([filterAfter, queryAfter]), 'the replay returns the current state, which it did not write');

  const replayedQuery = await call('apply_change', queryAddRequest);
  assert.equal(replayedQuery.revision, 3, 'the second replay changes no revision either');
  assert.deepEqual(replayedQuery.result, queryAddResult, 'the replay returns the recorded result of the query perspective add');

  const replayedEdit = await call('apply_change', editRequest);
  assert.equal(replayedEdit.revision, 3);
  assert.deepEqual(replayedEdit.result, editResult, 'the replay returns the recorded result of the edit');

  await assert.rejects(call('apply_change', {...editRequest, payload: {...editRequest.payload, view: 'timeline'}}), error => error.code === 'idempotency_conflict', 'the same operation ID cannot later carry a view');
  await assert.rejects(call('apply_change', {...addRequest, payload: {...addRequest.payload, filter: {flagged: false}}}), error => error.code === 'idempotency_conflict', 'the same operation ID cannot carry a different definition');
  assert.deepEqual(await operationRows(), before.operations, 'replays and rejected requests write no receipt and no revision');
  assert.deepEqual(await perspectiveRows(), before.perspectives, 'replays and rejected requests write no row');

  const undone = await call('undo_change', {schemaVersion: 2, operationId: crypto.randomUUID(), expectedRevision: 3, undoOf: editOperationId});
  assert.equal(undone.revision, 4, 'Undo commits one new revision');
  const restored = undone.perspectives.find(row => row.id === filterPerspectiveId);
  assert.deepEqual([restored.name, restored.description, restored.definition_version], ['Flagged reading', 'Filter view', 1], 'Undo restores the values the edit replaced');
  assert.equal(Object.hasOwn(restored, 'view'), false, 'Undo restores the row without a view');
  const restoredRow = (await f.admin.query('SELECT name,description,view,revision FROM state.perspectives WHERE user_id=$1 AND id=$2', [user, filterPerspectiveId])).rows[0];
  assert.deepEqual([restoredRow.name, restoredRow.description, restoredRow.view], [stored('Flagged reading'), stored('Filter view'), null], 'Undo writes the restored row and no view');
  assert.equal(Number(restoredRow.revision), 4);
  assert.deepEqual(await views(), [{id: filterPerspectiveId, view: null}, {id: queryPerspectiveId, view: null}], 'no saved row gains a view through Undo');

  const reread = await call('list_perspectives');
  const listed = reread.perspectives.find(row => row.id === filterPerspectiveId);
  assert.deepEqual(listed, {id: filterPerspectiveId, name: 'Flagged reading', description: 'Filter view', filter: {flagged: true}, definition_version: 1, revision: 4, created_at: firstInstant, updated_at: now}, 'a later read returns the restored values');
  assert.deepEqual((await call('query_perspective', {id: filterPerspectiveId})).perspective, listed, 'query_perspective returns the restored values');

  const removed = await call('undo_change', {schemaVersion: 2, operationId: crypto.randomUUID(), expectedRevision: 4, undoOf: queryAddOperationId});
  assert.equal(removed.revision, 5);
  assert.deepEqual(removed.perspectives.map(row => row.id), [filterPerspectiveId], 'Undo of the pre-0016 add withdraws only that perspective');
  assert.deepEqual(await views(), [{id: filterPerspectiveId, view: null}], 'the withdrawn perspective leaves no view behind');
  const receipts = await operationRows();
  assert.deepEqual(receipts.slice(0, 3), before.operations, 'Undo keeps the receipts written before 0016 unchanged');
  assert.deepEqual(receipts.slice(3).map(row => [row.undo_of, Number(row.revision_after)]), [[editOperationId, 4], [queryAddOperationId, 5]], 'each Undo records the operation it reverses');
});
