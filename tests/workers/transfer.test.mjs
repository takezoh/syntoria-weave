import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { promisify } from 'node:util';
import { exportData, transferDigest } from '../../lib/adapters/postgres/transfer.ts';
import { createPostgresActionStore, cursorScope } from '../../lib/adapters/postgres/action-store.ts';
import { issuePrincipal } from '../../lib/server/node/principal.ts';
import { actionCall } from '../../lib/application/action-service.ts';
import { postgresFixture } from '../helpers/postgres.mjs';
import { convertLegacy, createBackup, d1ImportSql, readTables } from '../../scripts/cloudflare-transfer.mjs';

const execFile = promisify(execFileCallback);
const at = '2026-12-16T09:00:00.000Z';
const user = 'legacy-opaque-synthetic';
const item = '11111111-1111-4111-8111-111111111111';
const project = '22222222-2222-4222-8222-222222222222';
const view = '33333333-3333-4333-8333-333333333333';
const nextView = '44444444-4444-4444-8444-444444444444';
const exactNotes = 'NUL\0😀\ud800\n';

function manifest(data) {
  return {
    version: 1, sha256: transferDigest(data),
    counts: Object.fromEntries(Object.entries(data.tables).map(([table, rows]) => [table, rows.length])),
  };
}

test('a real v10 synthetic Postgres export converts, reads back and restores with an independent admission ledger', async t => {
  const pg = await postgresFixture();
  t.after(() => pg.close());
  const directory = await mkdtemp(join(tmpdir(), 'item-transfer-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const principal = issuePrincipal({ user, issuer: 'https://legacy.example.test', subject: 'synthetic', connectionId: 'client',
    clientId: 'client', actorKind: 'client', scopes: ['state:read', 'state:write'] });
  const ids = [project, item, view, nextView];
  const invoke = (name, args) => actionCall({
    store: createPostgresActionStore(pg.pool, principal), clock: () => at,
    changeCursorScope: async () => cursorScope(user, 'old'), newId: () => ids.shift(),
  }, name, args);
  const apply = (expectedRevision, kind, payload) => invoke('apply_change', {
    schemaVersion: 2, expectedRevision, operationId: crypto.randomUUID(), kind, payload,
  });
  await apply(0, 'project_add', { name: 'Project', description: 'Preserved description' });
  await apply(1, 'add', { title: 'Action', project_id: project, notes: exactNotes, metadata: 'raw edit context' });
  await apply(2, 'perspective_add', { name: 'V1', filter: { project_id: project } });
  await apply(3, 'perspective_add', { name: 'V2', query: { order_by: [{ field: 'title', direction: 'desc' }] } });
  await pg.admin.query('INSERT INTO identity.subjects (issuer,subject,user_id,enabled) VALUES ($1,$2,$3,false)',
    ['https://legacy.example.test', 'synthetic', user]);
  const data = JSON.parse(JSON.stringify(await exportData(pg.admin)));
  const converted = convertLegacy(data, manifest(data), { epoch: 'import', at });
  assert.equal(converted.tables.user_heads[0].revision, 4);
  assert.deepEqual(converted.tables.perspectives.map(row => JSON.parse(row.body).type), ['action', 'action']);
  assert.equal(converted.tables.legacy_records.length, Object.values(manifest(data).counts).reduce((sum, count) => sum + count, 0));
  const action = JSON.parse(converted.tables.items.find(row => row.id === item).body);
  assert.equal(action.notes, exactNotes);
  assert.equal(action.metadata, 'raw edit context');
  assert.equal(action.project_id, project);
  assert.equal(action.provenance.created_by.id, 'client');
  assert.deepEqual(converted.tables.admissions, []);

  const collision = structuredClone(data);
  collision.tables['state.projects'][0].id = item;
  assert.throws(() => convertLegacy(collision, manifest(collision), { epoch: 'import', at }), /action_project_id_collision/);
  assert.throws(() => convertLegacy(data, { ...manifest(data), sha256: 'corrupt' }, { epoch: 'import', at }), /transfer_manifest_mismatch/);
  const missingWatermark = structuredClone(data);
  missingWatermark.tables['state.operations'] = [];
  assert.throws(() => convertLegacy(missingWatermark, manifest(missingWatermark), { epoch: 'import', at }), /source_watermark_mismatch/);

  const source = join(directory, 'synthetic-export.json');
  const target = join(directory, 'candidate.sqlite');
  const backup = join(directory, 'backup.json');
  const restored = join(directory, 'restored.sqlite');
  const sql = join(directory, 'candidate.sql');
  const ledger = join(directory, 'admissions.json');
  await writeFile(source, JSON.stringify(data), { mode: 0o600 });
  await writeFile(source + '.manifest.json', JSON.stringify(manifest(data)), { mode: 0o600 });
  const run = (...args) => execFile(process.execPath, ['--import', './scripts/testing/register-loader.mjs', 'scripts/cloudflare-transfer.mjs', ...args]);
  await run('convert', source, target, at);
  const audit = JSON.parse(await readFile(target + '.manifest.json', 'utf8'));
  assert.equal(audit.counts.legacy_records, converted.tables.legacy_records.length);
  assert.equal(audit.projectionSha256, converted.projectionSha256);

  const db = new DatabaseSync(target);
  const oldEpoch = db.prepare('SELECT epoch FROM user_heads').get().epoch;
  db.prepare('INSERT INTO admissions VALUES (?,?,?,?,?,?,?,?,?)').run(
    'https://access.example.test', 'synthetic', 'mcp', user, 'bot', 'bot', 1, 1, 0);
  db.close();
  await run('backup', target, backup);
  await run('sql', backup, sql);
  const staged = new DatabaseSync(':memory:');
  t.after(() => staged.close());
  for (const migration of ['0001_items.sql', '0002_event_delivery.sql', '0003_migration_safety.sql'])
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
  await writeFile(ledger, '[]', { mode: 0o600 });
  await run('restore', backup, restored, ledger);
  const result = new DatabaseSync(restored, { readOnly: true });
  t.after(() => result.close());
  assert.notEqual(result.prepare('SELECT epoch FROM user_heads').get().epoch, oldEpoch);
  assert.equal(result.prepare('SELECT revision FROM user_heads').get().revision, 4);
  assert.equal(result.prepare('SELECT enabled FROM admissions').get().enabled, 0);
  assert.equal(result.prepare('SELECT COUNT(*) AS count FROM legacy_records').get().count, audit.counts.legacy_records);
  assert.equal(JSON.parse(result.prepare('SELECT body FROM items WHERE id=?').get(item).body).notes, exactNotes);
  await assert.rejects(run('restore', backup, restored, ledger));
});
