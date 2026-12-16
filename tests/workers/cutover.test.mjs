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
import { compareCutover, compareRecovery, createBackup, inspectLegacyRecord, readTables, restoreBackup, stageCutover, writeTables } from '../../scripts/cloudflare-transfer.mjs';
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
    schemaVersion: 2, expectedRevision: 1, operationId: edit, kind: 'edit', payload: { id: item, title: 'After edit' },
  });
  const proposalOp = crypto.randomUUID();
  const proposal = { title: 'Report', instructions: 'Synthetic', scope: 'Draft', outcome: 'Draft', exclusions: '', source: 'Test' };
  await invoke('propose_collaboration', { schemaVersion: 2, expectedRevision: 2, operationId: proposalOp, action_id: item, proposal });
  await pg.admin.query(`INSERT INTO state.mcp_subscriptions (user_id,connection_id,expires_at,resource)
    VALUES ($1,'inactive-connection','2000-01-01T00:00:00Z','action-state://current'), ($1,'inactive-connection','2000-01-01T00:00:00Z','action-state://assigned')`, [user]);
  await pg.admin.query(`INSERT INTO state.webhook_subscriptions
    (user_id,id,issuer,subject,client_id,connection_id,event_name,canonical_arguments,url,state,generation,secret_ciphertext)
    VALUES ($1,'old-sub','https://legacy.example.test','fixture','client','connection','test','{}','https://receiver.example.test','stopped',2,'synthetic-ciphertext')`, [user]);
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
  for (const [field, different] of Object.entries({
    revision: '99', canonical_payload: '{"inconsistent":true}', result: '{"inconsistent":true}', delta: '{"inconsistent":true}',
  })) {
    const conflictingReceipt = structuredClone(source);
    const conflictingRow = conflictingReceipt.transfer.tables['state.collaboration_history'].find(row => row.operation_id === proposalOp);
    conflictingRow[field] = different;
    conflictingReceipt.manifest.sha256 = createHash('sha256').update(JSON.stringify(conflictingReceipt.transfer)).digest('hex');
    assert.throws(() => stageCutover(conflictingReceipt, { epoch: 'import', at }), /legacy_receipt_mismatch/, field);
  }
  assert.equal(stage.findings.length, 0);
  assert.equal(stage.tables.thread_posts.length, 0);
  assert.deepEqual(stage.tables.legacy_collaboration_links.map(row => [row.legacy_item_id, row.blocks_conversion]), [[item, 1]]);
  const undo = stage.tables.legacy_undo_candidates.find(row => row.operation_id === edit);
  assert.equal(undo.disposition, 'convertible');
  assert.equal(JSON.parse(undo.body).changes[0].before.title, 'Before edit');
  assert.equal(stage.tables.legacy_undo_candidates.find(row => row.operation_id === add).disposition, 'identity_change');

  const candidate = new DatabaseSync(':memory:');
  t.after(() => candidate.close());
  for (const migration of ['0001_items.sql', '0002_event_delivery.sql', '0003_migration_safety.sql', '0004_imported_operation_reservations.sql']) {
    candidate.exec(await readFile(new URL('../../db/d1/migrations/' + migration, import.meta.url), 'utf8'));
  }
  writeTables(candidate, stage.tables);
  const backup = createBackup(readTables(candidate));
  const check = compareCutover(source, backup, at);
  assert.deepEqual(check.findings.map(row => row.code).sort(), ['legacy_collaboration_read_only', 'legacy_undo_identity_change']);
  assert.throws(() => releaseFences(stage.tables, check, { ...signoff(check), decisions: [] }, at), /cutover_blocked/);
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
  const thread = await rpc('list_item_thread', { item_id: item });
  assert.deepEqual(thread, { posts: [], next_id: null });
  const archived = inspectLegacyRecord(backup, { collaboration: stage.tables.legacy_collaboration_links[0].collaboration_id });
  assert.deepEqual(JSON.parse(archived.record.body).proposal, proposal);
  assert.equal(archived.history.length, 1);
  assert.equal(JSON.parse(archived.history[0].body).decision, 'pending');
  const undoArgs = { schemaVersion: 2, operation_id: crypto.randomUUID(), expected_revision: 3, undo_of: edit };
  assert.equal((await rpc('undo_item_change', undoArgs)).error.code, 'cutover_blocked');
  const afterApproval = approved.migration_fences[0];
  candidate.prepare('UPDATE migration_fences SET released_at=?,evidence_sha256=? WHERE user_id=? AND epoch=?')
    .run(afterApproval.released_at, afterApproval.evidence_sha256, user, afterApproval.epoch);
  assert.equal((await rpc('apply_item_change', { schemaVersion: 2, operation_id: crypto.randomUUID(), expected_revision: 3,
    change: { kind: 'put_item', id: item, type: 'project' } })).error.code, 'legacy_collaboration_conflict');
  const reverted = await rpc('undo_item_change', undoArgs);
  assert.equal(reverted.legacy_undo_of, edit);
  assert.equal(reverted.changes[0].after.title, 'Before edit');
  assert.deepEqual(await rpc('undo_item_change', undoArgs), reverted);
  assert.equal((await rpc('undo_item_change', { ...undoArgs, operation_id: crypto.randomUUID(), expected_revision: 4 })).error.code, 'not_undoable');
  const oldInputs = source.transfer.tables['state.operations'].find(row => row.operation_id === edit).canonical_payload;
  assert.deepEqual(await rpc('get_item_operation', { operation_id: edit }), { status: 'imported' });
  assert.equal(inspectLegacyRecord(backup, { operation: edit, canonicalPayload: oldInputs }).migration_undo_disposition, 'convertible');
  assert.throws(() => inspectLegacyRecord(backup, { operation: edit, canonicalPayload: 'different' }), /legacy_receipt_payload_mismatch/);
  assert.equal((await rpc('apply_item_change', { schemaVersion: 2, operation_id: edit, expected_revision: 4,
    change: { kind: 'put_item', id: item, title: 'Duplicate old operation' } })).error.code, 'legacy_operation_id');

  const missingReservation = { ...backup.data.tables, legacy_undo_candidates: backup.data.tables.legacy_undo_candidates
    .filter(row => row.operation_id !== edit) };
  assert(compareCutover(source, createBackup(missingReservation), at).findings.some(row =>
    row.code === 'target_table_mismatch' && row.key === 'legacy_undo_candidates'));

  const wrongSource = structuredClone(source);
  wrongSource.inventory.tables['state.webhook_deliveries'] = [];
  assert(compareCutover(wrongSource, backup, at).findings.some(row => row.code === 'operational_inventory_seal_mismatch'));
  const unexpectedTable = structuredClone(source);
  unexpectedTable.inventory.census.push('state.unclassified');
  assert(compareCutover(unexpectedTable, backup, at).findings.some(row => row.code === 'unclassified_catalog_difference'));
  const corrupted = structuredClone(stage.tables);
  corrupted.legacy_records = corrupted.legacy_records.filter(row => row.source_table !== 'state.webhook_deliveries');
  const wrongTarget = compareCutover(source, createBackup(corrupted), at);
  assert(wrongTarget.findings.some(row => row.code === 'target_table_mismatch' && row.key === 'legacy_records'));
  assert.throws(() => releaseFences(corrupted, wrongTarget, signoff(wrongTarget), at), /cutover_blocked/);

  const operations = readTables(candidate);
  operations.item_subscriptions.push({ user_id: user, id: 'synthetic-new-sub', generation: 1, enabled: 1, after_revision: 3, receiver_id: 'fixture' });
  const unfinishedBackup = createBackup(operations);
  const unfinishedRestore = restoreBackup(unfinishedBackup, { owner_id: user, credentials: [] }, 'after-undo');
  const deliveryCheck = compareRecovery({
    backup: unfinishedBackup, credential_ledger: { owner_id: user, credentials: [] }, observed_head: { user_id: user, revision: 4 },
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
});
