import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { promisify } from 'node:util';
import { exportData, transferDigest } from '../../lib/adapters/postgres/transfer.ts';
import { bindItemStore } from '../../lib/adapters/d1/item-store.ts';
import { createItemService } from '../../lib/application/item-service.ts';
import { canonical } from '../../lib/domain/values.ts';
import { createPostgresActionStore, cursorScope } from '../../lib/adapters/postgres/action-store.ts';
import { issuePrincipal } from '../../lib/server/node/principal.ts';
import { actionCall } from '../../lib/application/action-service.ts';
import { postgresFixture } from '../helpers/postgres.mjs';
import { sqliteBinding } from '../helpers/item-sqlite.mjs';
import { applyD1Backup, convertLegacy, createBackup, d1ImportSql, readTables, restoreBackup, verifyBackup } from '../../scripts/cloudflare-transfer.mjs';

const execFile = promisify(execFileCallback);
const at = '2026-12-16T09:00:00.000Z';
const user = 'legacy-opaque-synthetic';
const item = '11111111-1111-4111-8111-111111111111';
const project = '22222222-2222-4222-8222-222222222222';
const view = '33333333-3333-4333-8333-333333333333';
const nextView = '44444444-4444-4444-8444-444444444444';
const tag = '55555555-5555-4555-8555-555555555555';
const child = '66666666-6666-4666-8666-666666666666';
const exactNotes = 'NUL\0😀\ud800\n';

function manifest(data) {
  return {
    version: 1, sha256: transferDigest(data),
    counts: Object.fromEntries(Object.entries(data.tables).map(([table, rows]) => [table, rows.length])),
  };
}

test('a real v10 synthetic Postgres export converts, reads back and restores with an independent credential ledger', async t => {
  const pg = await postgresFixture();
  t.after(() => pg.close());
  const directory = await mkdtemp(join(tmpdir(), 'item-transfer-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const principal = issuePrincipal({ user, issuer: 'https://legacy.example.test', subject: 'synthetic', connectionId: 'client',
    clientId: 'client', actorKind: 'client', scopes: ['state:read', 'state:write'] });
  const ids = [project, tag, item, child, view, nextView];
  const invoke = (name, args) => actionCall({
    store: createPostgresActionStore(pg.pool, principal), clock: () => at,
    changeCursorScope: async () => cursorScope(user, 'old'), newId: () => ids.shift(),
  }, name, args);
  const apply = (expectedRevision, kind, payload) => invoke('apply_change', {
    schemaVersion: 2, expectedRevision, operationId: crypto.randomUUID(), kind, payload,
  });
  await apply(0, 'project_add', { name: 'Project', description: 'Preserved description' });
  await apply(1, 'tag_add', { name: 'Context' });
  await apply(2, 'add', { title: 'Action', project_id: project, notes: exactNotes, metadata: 'raw edit context', order: 8 });
  await apply(3, 'add', { title: 'Z child', parent_id: item, project_id: project, order: 2, tag_ids: [tag] });
  await apply(4, 'perspective_add', { name: 'V1', filter: { project_id: project } });
  const query = { order_by: [{ field: 'title', direction: 'desc', nulls: 'first' }] };
  await apply(5, 'perspective_add', { name: 'V2', query });
  await pg.admin.query('INSERT INTO identity.subjects (issuer,subject,user_id,enabled) VALUES ($1,$2,$3,false)',
    ['https://legacy.example.test', 'synthetic', user]);
  const data = JSON.parse(JSON.stringify(await exportData(pg.admin)));
  const converted = convertLegacy(data, manifest(data), { epoch: 'import', at });
  assert.equal(converted.tables.item_head[0].revision, 6);
  const originalBackup = createBackup(converted.tables);
  const physicalReorder = Object.fromEntries(Object.entries(converted.tables).map(([table, rows]) => [table, [...rows].reverse()]));
  assert.deepEqual(verifyBackup({ ...originalBackup, data: { ...originalBackup.data, tables: physicalReorder } }).tables, physicalReorder);
  const permuted = { ...data, tables: Object.fromEntries(Object.entries(data.tables).reverse()
    .map(([table, rows]) => [table, [...rows].reverse()])) };
  const permutedConversion = convertLegacy(permuted, manifest(permuted), { epoch: 'import', at });
  assert.equal(permutedConversion.projectionSha256, converted.projectionSha256);
  assert.deepEqual(createBackup(permutedConversion.tables).manifest, originalBackup.manifest);
  assert.deepEqual(converted.tables.perspectives.map(row => JSON.parse(row.body).type), ['action', 'action']);
  assert(converted.tables.perspectives.every(row => row.view === null && Object.hasOwn(JSON.parse(row.body), 'view') === false), 'converted bodies keep no view member');
  assert.deepEqual(converted.tables.perspectives.map(row => JSON.parse(row.body).definition.definition_version), [2, 2]);
  assert.deepEqual(JSON.parse(converted.tables.perspectives.find(row => row.id === view).body).definition.query,
    { where: { and: [{ field: 'project_id', op: 'eq', value: project, include_descendants: false }] } });
  assert.deepEqual(JSON.parse(converted.tables.perspectives.find(row => row.id === nextView).body).definition.query, query);
  const oldOperations = data.tables['state.operations'];
  assert.equal(converted.tables.legacy_records.length,
    Object.values(manifest(data).counts).reduce((sum, count) => sum + count, 0) - oldOperations.length);
  assert.deepEqual(converted.tables.imported_operation_ids.map(row => row.operation_id).sort(),
    oldOperations.map(row => row.operation_id).sort());
  const action = JSON.parse(converted.tables.items.find(row => row.id === item).body);
  assert.equal(action.notes, exactNotes);
  assert.equal(action.metadata, 'raw edit context');
  assert.equal(action.project_id, project);
  assert.equal(action.order, 8);
  assert.equal(action.provenance.created_by.id, 'client');
  const projectItem = JSON.parse(converted.tables.items.find(row => row.id === project).body);
  assert.equal(projectItem.project_order, Number(data.tables['state.projects'][0].order));
  assert.equal(projectItem.description, 'Preserved description');
  const childItem = JSON.parse(converted.tables.items.find(row => row.id === child).body);
  assert.deepEqual([childItem.parent_id, childItem.project_id, childItem.order], [item, project, 2]);
  assert.deepEqual(converted.tables.tag_assignments.map(row => [row.item_id, row.tag_id]), [[child, tag]]);
  assert.deepEqual(converted.tables.item_credentials, []);

  const collision = structuredClone(data);
  collision.tables['state.projects'][0].id = item;
  assert.throws(() => convertLegacy(collision, manifest(collision), { epoch: 'import', at }), /action_project_id_collision/);
  assert.throws(() => convertLegacy(data, { ...manifest(data), sha256: 'corrupt' }, { epoch: 'import', at }), /transfer_manifest_mismatch/);
  const missingWatermark = structuredClone(data);
  missingWatermark.tables['state.operations'] = [];
  assert.throws(() => convertLegacy(missingWatermark, manifest(missingWatermark), { epoch: 'import', at }), /source_watermark_mismatch/);

  const mixedOwners = structuredClone(data);
  mixedOwners.tables['identity.subjects'].push({ ...mixedOwners.tables['identity.subjects'][0],
    subject: 'unrelated', user_id: 'unrelated-owner' });
  assert.throws(() => convertLegacy(mixedOwners, manifest(mixedOwners), { epoch: 'import', at }), /mixed_source_owners/);

  const source = join(directory, 'synthetic-export.json');
  const target = join(directory, 'candidate.sqlite');
  const backup = join(directory, 'backup.json');
  const restored = join(directory, 'restored.sqlite');
  const sql = join(directory, 'candidate.sql');
  const ledger = join(directory, 'item_credentials.json');
  await writeFile(source, JSON.stringify(data), { mode: 0o600 });
  await writeFile(source + '.manifest.json', JSON.stringify(manifest(data)), { mode: 0o600 });
  const run = (...args) => execFile(process.execPath, ['--import', './scripts/testing/register-loader.mjs', 'scripts/cloudflare-transfer.mjs', ...args]);
  await run('convert', source, target, at);
  const audit = JSON.parse(await readFile(target + '.manifest.json', 'utf8'));
  assert.equal(audit.counts.legacy_records, converted.tables.legacy_records.length);
  assert.equal(audit.projectionSha256, converted.projectionSha256);

  const db = new DatabaseSync(target);
  const oldEpoch = db.prepare('SELECT epoch FROM item_head').get().epoch;
  db.prepare('INSERT INTO item_credentials VALUES (?,?,?,?,?,?,?,?)').run(
    'https://access.example.test', 'access-service:0123456789abcdef0123456789abcdef.access', 'mcp', 'bot', 'bot', 1, 1, 0);
  db.close();
  await run('backup', target, backup);
  const artifact = JSON.parse(await readFile(backup, 'utf8'));
  const unrelated = structuredClone(artifact.data.tables);
  unrelated.items[0].user_id = 'unrelated';
  assert.throws(() => createBackup(unrelated), /invalid_owner_rows/);
  assert.throws(() => restoreBackup(artifact, { owner_id: 'unrelated', credentials: [] }, 'rotated'), /invalid_current_credentials/);
  const [credential] = artifact.data.tables.item_credentials;
  assert.throws(() => restoreBackup(artifact, { owner_id: user, credentials: [{ ...credential, enabled: 0 }] }, 'rotated'), /stale_credential/);
  await run('sql', backup, sql);
  const staged = new DatabaseSync(':memory:');
  t.after(() => staged.close());
  for (const migration of ['0001_items.sql', '0002_event_delivery.sql', '0003_migration_safety.sql', '0004_imported_operation_reservations.sql', '0005_item_only_legacy_archive.sql', '0006_imported_operation_ids.sql', '0007_cutover_fence_generation.sql', '0008_comments.sql', '0009_perspective_view.sql'])
    staged.exec(await readFile(new URL('../../db/d1/migrations/' + migration, import.meta.url), 'utf8'));
  staged.exec('BEGIN');
  staged.exec(await readFile(sql, 'utf8'));
  assert.equal(staged.prepare('PRAGMA foreign_key_check').all().length, 0);
  staged.exec('COMMIT');
  assert.equal(JSON.parse(staged.prepare('SELECT body FROM items WHERE id=?').get(item).body).notes, exactNotes);
  const large = readTables(staged);
  const row = large.items.find(row => row.id === item);
  row.body = JSON.stringify({ ...JSON.parse(row.body), notes: 'a'.repeat(65_536) });
  assert.throws(() => d1ImportSql(createBackup(large)), /sql_statement_budget_exceeded/);
  await writeFile(ledger, JSON.stringify({ owner_id: user, credentials: [] }), { mode: 0o600 });
  await run('restore', backup, restored, ledger);
  const result = new DatabaseSync(restored, { readOnly: true });
  t.after(() => result.close());
  assert.notEqual(result.prepare('SELECT epoch FROM item_head').get().epoch, oldEpoch);
  assert.equal(result.prepare('SELECT revision FROM item_head').get().revision, 6);
  assert.equal(result.prepare('SELECT enabled FROM item_credentials').get().enabled, 0);
  assert.equal(result.prepare('SELECT COUNT(*) AS count FROM legacy_records').get().count, audit.counts.legacy_records);
  assert.equal(JSON.parse(result.prepare('SELECT body FROM items WHERE id=?').get(item).body).notes, exactNotes);
  await assert.rejects(run('restore', backup, restored, ledger));
});

test('D1 upgrade reduces the old operation archive to independent IDs and preserves modern replay', async t => {
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  const migration = name => readFileSync(new URL('../../db/d1/migrations/' + name, import.meta.url), 'utf8');
  for (const name of ['0001_items.sql', '0002_event_delivery.sql', '0003_migration_safety.sql'])
    database.exec(migration(name));
  database.prepare('INSERT INTO item_head VALUES (?, ?, ?)').run(user, 0, 'synthetic');
  assert.throws(() => database.prepare('INSERT INTO item_head VALUES (?, ?, ?)').run('unrelated-owner', 0, 'other'));
  assert.throws(() => database.prepare('UPDATE item_head SET user_id=?').run('unrelated-owner'));
  assert.throws(() => database.prepare('DELETE FROM item_head').run());
  const archive = database.prepare('INSERT INTO legacy_records VALUES (?,?,?,?)');
  archive.run(user, 'state.operations', item, '{}');
  archive.run(user, 'state.operations', project, JSON.stringify({ canonical_payload: '{"name":"apply_change","args":{"title":"propose_collaboration"}}', result: '{}' }));
  archive.run(user, 'state.collaboration_history', item, '{}');
  archive.run(user, 'state.collaboration_history', view, '{}');
  const candidate = database.prepare('INSERT INTO legacy_undo_candidates VALUES (?,?,?,?)');
  candidate.run(user, project, 'convertible', '{"changes":[],"references":[]}');
  database.exec(migration('0004_imported_operation_reservations.sql'));
  assert.deepEqual(database.prepare('SELECT operation_id, disposition FROM legacy_undo_candidates ORDER BY operation_id').all()
    .map(row => [row.operation_id, row.disposition]), [
    [item, 'archive_only'], [project, 'convertible'], [view, 'collaboration_receipt'],
  ]);
  const standalone = crypto.randomUUID(), compensation = crypto.randomUUID(), resultOnly = crypto.randomUUID();
  archive.run(user, 'state.operations', standalone, JSON.stringify({ canonical_payload: '{"name":"update_collaboration"}', result: '{}' }));
  archive.run(user, 'state.operations', compensation, JSON.stringify({ canonical_payload: '{"name":"undo_change"}', result: '{}', undo_of: standalone }));
  archive.run(user, 'state.operations', resultOnly, JSON.stringify({ canonical_payload: '{"name":"apply_change"}', result: '{"collaboration_id":"synthetic"}' }));
  for (const id of [standalone, compensation, resultOnly]) candidate.run(user, id, 'archive_only', null);
  archive.run(user, 'state.collaborations', 'discarded-head', '{}');
  archive.run(user, 'state.webhook_deliveries', 'discarded-delivery', '{}');
  archive.run(user, 'state.mcp_subscriptions', 'assigned', '{"resource":"action-state://assigned"}');
  archive.run(user, 'state.mcp_subscriptions', 'current', '{"resource":"action-state://current"}');
  database.prepare("INSERT INTO legacy_collaboration_links VALUES (?, 'synthetic', ?, 1)").run(user, item);
  database.prepare("INSERT INTO items VALUES (?, ?, 'action', NULL, NULL, 'completed', ?, 0, '{}')").run(user, item, '"title"');
  database.prepare("INSERT INTO thread_posts VALUES (?, ?, ?, NULL, 1, ?)").run(user, item, view, JSON.stringify({id: view, item_id: item, text: 'Legacy comment', author: {id: 'actor', kind: 'user'}, created_at: at, revision: 1, reply_to: null}));
  const historicUndo = { schemaVersion: 2, operation_id: nextView, expected_revision: 0, undo_of: project };
  database.prepare("INSERT INTO operation_receipts VALUES (?, ?, 1, ?, 'actor', 'user', ?, NULL, '[]', ?)")
    .run(user, nextView, canonical({ name: 'undo_item_change', arguments: historicUndo }), at, project);

  database.exec(migration('0005_item_only_legacy_archive.sql'));
  assert.equal(database.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name LIKE '%collaboration%'").get().n, 0);
  assert.deepEqual(database.prepare('SELECT source_key FROM legacy_records ORDER BY source_key').all().map(row => row.source_key),
    [project, 'current']);
  assert.deepEqual(database.prepare('SELECT operation_id,disposition FROM legacy_undo_candidates ORDER BY operation_id').all()
    .map(row => [row.operation_id, row.disposition]), [[project, 'convertible']]);
  assert.equal(database.prepare('SELECT status FROM items').get().status, 'completed');
  assert.equal(database.prepare('SELECT count(*) AS n FROM thread_posts').get().n, 1);
  assert.equal(database.prepare('SELECT count(*) AS n FROM operation_receipts').get().n, 1);
  database.exec(migration('0006_imported_operation_ids.sql'));
  database.exec(migration('0007_cutover_fence_generation.sql'));
  database.exec(migration('0008_comments.sql'));
  database.exec(migration('0009_perspective_view.sql'));
  assert.deepEqual(database.prepare('SELECT operation_id FROM imported_operation_ids').all().map(row => row.operation_id), [project]);
  assert.deepEqual(database.prepare('SELECT source_key FROM legacy_records').all().map(row => row.source_key), ['current']);
  assert.equal(database.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name LIKE '%legacy_undo%'").get().n, 0);
  assert.equal(database.prepare("SELECT count(*) AS n FROM pragma_table_info('operation_receipts') WHERE name='legacy_undo_of'").get().n, 0);
  assert.equal(database.prepare('SELECT status FROM items').get().status, 'completed');
  assert.equal(database.prepare('SELECT count(*) AS n FROM comments').get().n, 1);
  assert.equal(database.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='thread_posts'").get().n, 0);

  const access = { issuer: 'https://access.example.test', subject: 'owner', channel: 'web',
    actor: { id: 'actor', kind: 'user' }, version: 1, canWrite: true };
  database.prepare('INSERT INTO item_credentials VALUES (?, ?, ?, ?, ?, 1, 1, 1)')
    .run(access.issuer, access.subject, access.channel, access.actor.id, access.actor.kind);
  database.exec('UPDATE item_head SET revision=1');
  const invoke = createItemService({ store: bindItemStore(sqliteBinding(database), user, access, Number.MAX_SAFE_INTEGER),
    access, now: () => at, changeScope: async () => 'scope', storeScope: async () => 'scope' });
  assert.deepEqual(await invoke('undo_item_change', historicUndo),
    (await invoke('get_item_operation', { operation_id: nextView })).receipt);
  await assert.rejects(invoke('undo_item_change', { ...historicUndo, operation_id: crypto.randomUUID(),
    expected_revision: 1, undo_of: nextView }), { code: 'not_undoable' });
});


test('large bound transfers use separate batches and never authorize a failed staged import', async t => {
  function fresh() {
    const database = new DatabaseSync(':memory:');
    t.after(() => database.close());
    for (const name of ['0001_items.sql', '0002_event_delivery.sql', '0003_migration_safety.sql', '0004_imported_operation_reservations.sql', '0005_item_only_legacy_archive.sql', '0006_imported_operation_ids.sql', '0007_cutover_fence_generation.sql', '0008_comments.sql', '0009_perspective_view.sql'])
      database.exec(readFileSync(new URL('../../db/d1/migrations/' + name, import.meta.url), 'utf8'));
    return database;
  }
  const source = fresh();
  const tables = readTables(source);
  tables.item_head.push({ user_id: user, revision: 0, epoch: 'import' });
  tables.migration_fences.push({ user_id: user, epoch: 'import', released_at: null, evidence_sha256: null });
  tables.item_credentials.push({ issuer: 'https://synthetic.example.test', subject: 'user', channel: 'web',
    actor_id: 'person', actor_kind: 'user', version: 1, enabled: 1, can_write: 1 });
  for (const [id, parent_id, type] of [[item, project, 'action'], [project, null, 'project']]) {
    tables.items.push({ user_id: user, id, type, parent_id, project_id: null,
      status: 'active', title_key: JSON.stringify(type), revision: 0, body: '{}' });
  }
  for (const [index, size] of [300_000, 300_000, 900_000].entries())
    tables.legacy_records.push({ user_id: user, source_table: 'state.actions', source_key: String(index),
      body: JSON.stringify({ body: '古'.repeat(Math.floor(size / 3)) }) });
  const backup = createBackup(tables);

  function limited(database, omit = false) {
    const inner = sqliteBinding(database);
    return { withSession: () => ({
      prepare(sql) {
        return { value: inner.prepare(sql), bytes: Buffer.byteLength(sql), sql,
          bind(...args) {
            return { value: inner.prepare(sql).bind(...args), bytes: Buffer.byteLength(JSON.stringify({ sql, args })), sql };
          } };
      },
      async batch(statements) {
        assert.ok(statements.reduce((n, statement) => n + statement.bytes, 0) < 1_000_000);
        if (omit && statements.some(statement => statement.sql.includes(' FROM items WHERE rowid>')))
          return [{ results: [] }];
        return inner.batch(statements.map(statement => statement.value));
      },
    }) };
  }

  const target = fresh();
  const races = await Promise.allSettled([applyD1Backup(limited(target), backup), applyD1Backup(limited(target), backup)]);
  const winners = races.filter(result => result.status === 'fulfilled');
  assert.equal(winners.length, 1);
  assert.deepEqual(winners[0].value.manifest.table_digests, backup.manifest.table_digests);
  assert.deepEqual(target.prepare('PRAGMA foreign_key_check').all(), []);

  const incomplete = fresh();
  await assert.rejects(applyD1Backup(limited(incomplete, true), backup), /d1_readback_mismatch/);
  const staged = readTables(incomplete);
  assert.deepEqual(staged.migration_fences.map(row => ({ ...row })), tables.migration_fences);
  assert.equal(staged.item_credentials.length, 0);
  assert.equal(staged.legacy_records.length, 3);
  await assert.rejects(applyD1Backup(limited(incomplete), backup));

  const unfenced = fresh();
  await assert.rejects(applyD1Backup(limited(unfenced), createBackup({ ...tables, migration_fences: [] })),
    /d1_large_backup_requires_fence/);
  assert.equal(readTables(unfenced).item_head.length, 0);
});
