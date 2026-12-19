import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createItemWorker } from '../../lib/server/worker/entry.ts';
import { sqliteBinding } from '../helpers/item-sqlite.mjs';
import { actionCall } from '../../lib/application/action-service.ts';
import { createPostgresActionStore, cursorScope } from '../../lib/adapters/postgres/action-store.ts';
import { issuePrincipal } from '../../lib/server/node/principal.ts';
import { postgresFixture } from '../helpers/postgres.mjs';
import { captureLegacyMigrationSource } from '../../scripts/legacy-operational-inventory.mjs';
import { compareCutover, compareRecovery, convertLegacy, createBackup, readTables, restoreBackup, stageCutover, writeTables } from '../../scripts/cloudflare-transfer.mjs';
import { releaseFences } from '../../scripts/cloudflare-reconcile.mjs';

const at = '2026-12-16T09:00:00.000Z';
const user = 'synthetic-owner';

function signoff(check) {
  return { source_sha256: check.sourceSha256, target_sha256: check.targetSha256, old_write_paths_fenced: true,
    decisions: check.findings.filter(row => row.approval).map(({ user, key, code }) => ({ user, key, code, reason: 'Synthetic operator disposition' })) };
}

test('a same-snapshot v10 and operational inventory detects missing and unresolved records, blocks writes, and reconciles recovery', async t => {
  const pg = await postgresFixture();
  t.after(() => pg.close());
  const principal = issuePrincipal({ user, issuer: 'https://legacy.example.test', subject: 'synthetic', connectionId: 'client',
    clientId: 'client', actorKind: 'client', scopes: ['state:read', 'state:write'] });
  const invoke = (name, args) => actionCall({
    store: createPostgresActionStore(pg.pool, principal), clock: () => at,
    changeCursorScope: async () => cursorScope(user, 'old'), newId: () => crypto.randomUUID(),
  }, name, args);
  const add = crypto.randomUUID(), edit = crypto.randomUUID();
  const created = await invoke('apply_change', {
    schemaVersion: 2, expectedRevision: 0, operationId: add, kind: 'add', payload: { title: 'Before edit' },
  });
  const item = created.actions[0].id;
  await invoke('apply_change', {
    schemaVersion: 2, expectedRevision: 1, operationId: edit, kind: 'edit', payload: { id: item, title: 'After edit', status: 'completed' },
  });
  const proposalOp = crypto.randomUUID();
  const proposal = { title: 'Report', instructions: 'Collaboration-only marker', scope: 'Draft', outcome: 'Draft', exclusions: '', source: 'Test' };
  await invoke('propose_collaboration', { schemaVersion: 2, expectedRevision: 2, operationId: proposalOp, action_id: item, proposal });
  await pg.admin.query(`INSERT INTO state.mcp_subscriptions (user_id,connection_id,expires_at,resource)
    VALUES ($1,'inactive-connection','2000-01-01T00:00:00Z','action-state://current'), ($1,'inactive-connection','2000-01-01T00:00:00Z','action-state://assigned')`, [user]);
  await pg.admin.query(`INSERT INTO state.webhook_subscriptions
    (user_id,id,issuer,subject,client_id,connection_id,event_name,canonical_arguments,url,state,generation,secret_ciphertext)
    VALUES ($1,'old-sub','https://legacy.example.test','fixture','client','connection','collaboration_changed','{}','https://receiver.example.test','stopped',2,'synthetic-ciphertext')`, [user]);
  await pg.admin.query(`INSERT INTO state.webhook_batches
    (user_id,id,operation_id,revision,size,cursor,enqueue_state) VALUES ($1,'batch',$2,2,1,1,'enqueued')`, [user, edit]);
  await pg.admin.query(`INSERT INTO state.webhook_deliveries
    (user_id,id,batch_id,position,subscription_id,subscription_generation,body,state,attempts)
    VALUES ($1,'delivery','batch',0,'old-sub',1,'synthetic-payload','pending',1)`, [user]);
  const capture = async () => JSON.parse(JSON.stringify(await captureLegacyMigrationSource(pg.admin)));
  const pending = await capture();
  assert.equal(JSON.stringify(pending.inventory).includes('synthetic-ciphertext'), false);
  assert.equal(JSON.stringify(pending.inventory).includes('synthetic-payload'), false);
  const pendingStage = stageCutover(pending, { epoch: 'import', at });
  assert(pendingStage.findings.some(row => row.code === 'pending_webhook_delivery'));
  const pendingCheck = compareCutover(pending, createBackup(pendingStage.tables), at);
  assert.throws(() => releaseFences(pendingStage.tables, pendingCheck, signoff(pendingCheck), at), /cutover_blocked/);
  await pg.admin.query("UPDATE state.webhook_deliveries SET state='delivered' WHERE user_id=$1", [user]);
  const source = await capture();
  const stage = stageCutover(source, { epoch: 'import', at });
  await pg.admin.query(`INSERT INTO state.mcp_subscriptions (user_id,connection_id,expires_at,resource)
    VALUES ('unrelated-owner','old-connection','2000-01-01T00:00:00Z','action-state://current')`);
  const mixedSource = await capture();
  const mixedStage = stageCutover(mixedSource, { epoch: 'import', at });
  const mixedCheck = compareCutover(mixedSource, createBackup(mixedStage.tables), at);
  assert(mixedCheck.findings.some(row => row.code === 'operational_owner_missing' && row.user === 'unrelated-owner'));
  assert.throws(() => releaseFences(mixedStage.tables, mixedCheck, signoff(mixedCheck), at), /cutover_blocked/);
  assert(mixedStage.tables.legacy_records.every(row => row.user_id === user));
  assert(source.transfer.tables['state.operations'].some(row => row.operation_id === proposalOp));
  assert(source.transfer.tables['state.collaboration_history'].some(row => row.operation_id === proposalOp));
  assert.equal(JSON.parse(stage.tables.items[0].body).status, 'completed');
  assert.equal(JSON.stringify(stage.tables).includes('Collaboration-only marker'), false);
  assert.equal(JSON.stringify(stage.tables).includes(proposalOp), false);
  assert.equal(Object.hasOwn(stage.tables, 'legacy_collaboration_links'), false);
  assert.equal(stage.excluded['state.operations'], 1);
  assert.equal(stage.excluded['state.collaborations'], 1);
  assert.equal(stage.excluded['state.collaboration_history'], 1);

  assert.equal(stage.excluded['state.mcp_subscriptions'], 1);
  assert.equal(stage.excluded['state.webhook_subscriptions'], 1);
  assert.equal(stage.excluded['state.webhook_batches'], 1);
  assert.equal(stage.excluded['state.webhook_deliveries'], 1);
  assert.equal(stage.tables.legacy_records.filter(row => row.source_table === 'state.mcp_subscriptions').length, 1);
  assert.equal(stage.tables.legacy_records.some(row => row.source_table.startsWith('state.webhook_')), false);
  for (const marker of ['both', 'command', 'result', 'paired']) {
    const variant = structuredClone(source);
    const operation = variant.transfer.tables['state.operations'].find(row => row.operation_id === proposalOp);
    if (marker !== 'paired') variant.transfer.tables['state.collaboration_history'] = [];
    if (marker === 'command' || marker === 'paired') operation.result = '{"details":"Collaboration-only marker"}';
    if (marker === 'result' || marker === 'paired') operation.canonical_payload = '{"name":"apply_change","args":{}}';
    if (marker === 'paired') variant.transfer.tables['state.collaboration_history'][0].result = '{}';
    variant.manifest.counts['state.collaboration_history'] = variant.transfer.tables['state.collaboration_history'].length;
    variant.manifest.sha256 = createHash('sha256').update(JSON.stringify(variant.transfer)).digest('hex');
    variant.inventory.sourceSha256 = variant.manifest.sha256;
    const observed = stageCutover(variant, { epoch: 'import', at });
    assert.equal(observed.excluded['state.operations'], 1, marker);
    assert.equal(JSON.stringify(observed.tables).includes(proposalOp), false, marker);
    assert.equal(JSON.stringify(observed.tables).includes('Collaboration-only marker'), false, marker);
    assert.equal(observed.tables.item_head[0].revision, 3, marker);
  }
  const dependent = structuredClone(source);
  const compensation = crypto.randomUUID();
  const operationsForReview = dependent.transfer.tables['state.operations'];
  operationsForReview.push({ ...operationsForReview.find(row => row.operation_id === edit),
    operation_id: compensation, undo_of: proposalOp, revision_before: '3', revision_after: '4' });
  dependent.manifest.counts['state.operations']++;
  dependent.manifest.sha256 = createHash('sha256').update(JSON.stringify(dependent.transfer)).digest('hex');
  dependent.inventory.sourceSha256 = dependent.manifest.sha256;
  const dependentStage = stageCutover(dependent, { epoch: 'import', at });
  assert.equal(dependentStage.excluded['state.operations'], 2);
  assert.equal(JSON.stringify(dependentStage.tables).includes(compensation), false);
  assert.equal(dependentStage.tables.item_head[0].revision, 4);
  assert.equal(stage.findings.length, 0);
  assert.equal(stage.tables.comments.length, 0);
  assert.deepEqual(new Set(stage.tables.imported_operation_ids?.map(row => row.operation_id)), new Set([add, edit]));
  assert.equal(stage.tables.legacy_records.some(row => row.source_table === 'state.operations'), false);
  assert(stage.tables.imported_operation_ids.every(row => Object.keys(row).sort().join(',') === 'operation_id,user_id'));
  assert.equal(JSON.stringify(stage.tables).includes('Before edit'), false);

  const candidate = new DatabaseSync(':memory:');
  t.after(() => candidate.close());
  for (const migration of ['0001_items.sql', '0002_event_delivery.sql', '0003_migration_safety.sql', '0004_imported_operation_reservations.sql', '0005_item_only_legacy_archive.sql', '0006_imported_operation_ids.sql', '0007_cutover_fence_generation.sql', '0008_comments.sql', '0009_perspective_view.sql']) {
    candidate.exec(await readFile(new URL('../../db/d1/migrations/' + migration, import.meta.url), 'utf8'));
  }
  writeTables(candidate, stage.tables);
  const backup = createBackup(readTables(candidate));
  assert.equal(backup.data.version, 5);
  assert.throws(() => createBackup({ ...backup.data.tables, legacy_records: [
    ...backup.data.tables.legacy_records,
    { user_id: user, source_table: 'state.collaborations', source_key: proposalOp, body: '{}' },
  ] }), /excluded_legacy_archive_data/);
  assert.throws(() => createBackup({ ...backup.data.tables, legacy_records: [
    ...backup.data.tables.legacy_records,
    { user_id: user, source_table: 'state.operations', source_key: edit,
      body: JSON.stringify(source.transfer.tables['state.operations'].find(row => row.operation_id === edit)) },
  ] }), /excluded_legacy_archive_data/);
  assert.throws(() => restoreBackup({ ...backup, data: { ...backup.data, version: 4 } },
    { owner_id: user, credentials: [] }, 'stale'), /backup_manifest_mismatch/);
  const check = compareCutover(source, backup, at);
  assert.deepEqual(check.findings, []);
  assert.deepEqual(check.excluded, stage.excluded);
  const approved = releaseFences(stage.tables, check, signoff(check), at);
  assert.equal(approved.migration_fences[0].released_at, at);

  const pair = await generateKeyPair('RS256');
  const worker = createItemWorker({ keys: createLocalJWKSet({ keys: [await exportJWK(pair.publicKey)] }), now: () => at });
  const origin = 'https://items.example.test';
  const issuer = 'https://access.example.test';
  const credential = [issuer, 'synthetic-mcp', 'mcp', 'client', 'user', 1, 1, 1];
  candidate.prepare('INSERT INTO item_credentials VALUES (?,?,?,?,?,?,?,?)').run(...credential);
  const bearer = await new SignJWT({ email: 'owner@example.test' }).setIssuer(issuer).setAudience('mcp').setSubject('synthetic-mcp')
    .setProtectedHeader({ alg: 'RS256' }).setIssuedAt().setExpirationTime('5m').sign(pair.privateKey);
  const env = { DATA: sqliteBinding(candidate), APP_ORIGIN: origin, ACCESS_ISSUER: issuer,
    WEB_AUDIENCE: 'web', MCP_AUDIENCE: 'mcp', OWNER_ID: user, OWNER_EMAIL: 'owner@example.test' };
  const rpc = async (name, args) => {
    const res = await worker.fetch(new Request(origin + '/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + bearer },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', id: 1, params: { name, arguments: args } }),
    }), env);
    return (await res.json()).result.structuredContent;
  };
  const comments = await rpc('list_item_comments', { item_id: item });
  assert.deepEqual(comments, { comments: [], next_id: null });
  assert.deepEqual(await rpc('get_item_operation', { operation_id: proposalOp }), { status: 'unknown' });
  const oldUndo = { schemaVersion: 2, operation_id: crypto.randomUUID(), expected_revision: 3, undo_of: edit };
  const modernEdit = { schemaVersion: 2, operation_id: crypto.randomUUID(), expected_revision: 3,
    change: { kind: 'put_item', id: item, title: 'Post-migration edit' } };
  assert.equal((await rpc('apply_item_change', modernEdit)).error.code, 'cutover_blocked');
  const afterApproval = approved.migration_fences[0];
  candidate.prepare('UPDATE migration_fences SET released_at=?,evidence_sha256=? WHERE user_id=? AND epoch=?')
    .run(afterApproval.released_at, afterApproval.evidence_sha256, user, afterApproval.epoch);
  assert.equal((await rpc('undo_item_change', oldUndo)).error.code, 'not_undoable');
  assert.deepEqual(await rpc('get_item_operation', { operation_id: edit }), { status: 'imported' });
  assert.equal((await rpc('apply_item_change', { schemaVersion: 2, operation_id: edit, expected_revision: 3,
    change: { kind: 'put_item', id: item, title: 'Duplicate old operation' } })).error.code, 'legacy_operation_id');
  assert.equal((await rpc('apply_item_change', modernEdit)).revision, 4);
  const undoArgs = { schemaVersion: 2, operation_id: crypto.randomUUID(), expected_revision: 4, undo_of: modernEdit.operation_id };
  const reverted = await rpc('undo_item_change', undoArgs);
  assert.equal(reverted.undo_of, modernEdit.operation_id);
  assert.equal(reverted.changes[0].after.title, 'After edit');
  assert.equal(reverted.changes[0].after.status, 'completed');
  assert.deepEqual(await rpc('undo_item_change', undoArgs), reverted);
  for (const undo_of of [modernEdit.operation_id, undoArgs.operation_id]) {
    assert.equal((await rpc('undo_item_change', { ...undoArgs, operation_id: crypto.randomUUID(),
      expected_revision: 5, undo_of })).error.code, 'not_undoable');
  }

  const missingReservation = { ...backup.data.tables, imported_operation_ids: backup.data.tables.imported_operation_ids
    .filter(row => row.operation_id !== edit) };
  assert(compareCutover(source, createBackup(missingReservation), at).findings.some(row =>
    row.code === 'target_table_mismatch' && row.key === 'imported_operation_ids'));

  const wrongSource = structuredClone(source);
  wrongSource.inventory.tables['state.webhook_deliveries'] = [];
  assert(compareCutover(wrongSource, backup, at).findings.some(row => row.code === 'operational_inventory_seal_mismatch'));
  const unexpectedTable = structuredClone(source);
  unexpectedTable.inventory.census.push('state.unclassified');
  assert(compareCutover(unexpectedTable, backup, at).findings.some(row => row.code === 'unclassified_catalog_difference'));
  const corrupted = structuredClone(stage.tables);
  corrupted.legacy_records = corrupted.legacy_records.filter(row => row.source_table !== 'state.mcp_subscriptions');
  const wrongTarget = compareCutover(source, createBackup(corrupted), at);
  assert(wrongTarget.findings.some(row => row.code === 'target_table_mismatch' && row.key === 'legacy_records'));
  assert.throws(() => releaseFences(corrupted, wrongTarget, signoff(wrongTarget), at), /cutover_blocked/);

  // Former linkage does not constrain the Item; new Comment content remains a normal Item operation.
  const converted = await rpc('apply_item_change', { schemaVersion: 2, operation_id: crypto.randomUUID(), expected_revision: 5,
    change: { kind: 'put_item', id: item, type: 'project' } });
  assert.equal(converted.changes[0].after.type, 'project');
  const posted = await rpc('apply_item_change', { schemaVersion: 2, operation_id: crypto.randomUUID(), expected_revision: 6,
    change: { kind: 'post_comment', id: crypto.randomUUID(), item_id: item, text: 'Independent Comment' } });
  assert.equal(posted.changes[0].after.text, 'Independent Comment');
  const operations = readTables(candidate);
  assert.equal(operations.comments.length, 1);
  operations.item_subscriptions.push({ user_id: user, id: 'synthetic-new-sub', generation: 1, enabled: 1, after_revision: 6, receiver_id: 'fixture' });
  const unfinishedBackup = createBackup(operations);
  const unfinishedRestore = restoreBackup(unfinishedBackup, { owner_id: user, credentials: [] }, 'after-undo');
  const deliveryCheck = compareRecovery({
    backup: unfinishedBackup, credential_ledger: { owner_id: user, credentials: [] }, observed_head: { user_id: user, revision: 7 },
  }, createBackup(unfinishedRestore));
  assert.deepEqual(deliveryCheck.findings.map(row => row.code), ['recovery_delivery_unverified']);
  assert.throws(() => releaseFences(unfinishedRestore, deliveryCheck, { ...signoff(deliveryCheck), decisions: [] }, at), /cutover_blocked/);

  const recoverySource = createBackup(approved);
  const restored = restoreBackup(recoverySource, { owner_id: user, credentials: [] }, 'restored');
  assert.equal(restored.migration_fences.find(row => row.epoch === 'restored').released_at, null);
  const recovery = { backup: recoverySource, credential_ledger: { owner_id: user, credentials: [] }, observed_head: { user_id: user, revision: 3 } };
  const recoveryCheck = compareRecovery(recovery, createBackup(restored));
  assert.deepEqual(recoveryCheck.findings, []);
  assert.equal(releaseFences(restored, recoveryCheck, signoff(recoveryCheck), at).migration_fences.at(-1).released_at, at);
  const tooNew = compareRecovery({ ...recovery, observed_head: { user_id: user, revision: 4 } }, createBackup(restored));
  assert.deepEqual(tooNew.findings.map(row => row.code), ['recovery_watermark_mismatch']);
  assert.throws(() => releaseFences(restored, tooNew, signoff(tooNew), at), /cutover_blocked/);

  const newProposal = crypto.randomUUID(), adopt = crypto.randomUUID(), complete = crypto.randomUUID();
  const newWork = await invoke('propose_collaboration', { schemaVersion: 2, expectedRevision: 3, operationId: newProposal,
    action_id: null, proposal: { ...proposal, title: 'Adopted Item', instructions: 'Persisted Item notes', scope: 'Discarded proposal scope' } });
  const adoption = await invoke('update_collaboration', { schemaVersion: 2, expectedRevision: 4, operationId: adopt,
    id: newWork.result.collaboration_id, command: 'adopt', action_id: null, delegate: false, payload: { version: 1 } });
  const adopted = adoption.result.changedIds[0];
  await invoke('apply_change', { schemaVersion: 2, expectedRevision: 5, operationId: complete,
    kind: 'edit', payload: { id: adopted, status: 'completed' } });
  const latest = await capture();
  const itemOnly = convertLegacy(latest.transfer, latest.manifest, { epoch: 'adopted', at });
  const adoptedItem = JSON.parse(itemOnly.tables.items.find(row => row.id === adopted).body);
  assert.equal(adoptedItem.status, 'completed');
  assert.equal(adoptedItem.notes, 'Persisted Item notes');
  assert.equal(itemOnly.tables.item_head[0].revision, 6);
  assert.equal(itemOnly.excluded['state.operations'], 3);
  for (const value of [newProposal, adopt, newWork.result.collaboration_id, 'Discarded proposal scope'])
    assert.equal(JSON.stringify(itemOnly.tables).includes(value), false);
  assert.equal(itemOnly.tables.imported_operation_ids.some(row => row.operation_id === complete), true);

});
