import { createHash, randomUUID } from 'node:crypto';
import { open, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { canonical, id, instant, perspectiveActions, perspectiveFilter, validateGraph } from '../lib/domain/core.ts';
import { assertItemCollectionBudget } from '../lib/domain/item-budget.ts';
import { evaluateItemPerspective, validateItemSnapshot } from '../lib/domain/item.ts';
import { evaluatePerspective, normalizePerspectiveQuery } from '../lib/domain/perspective-query.ts';
import { queryFromFilter } from '../lib/domain/query.ts';

import { excludedLegacyArchiveRecord, excludedLegacyOperations } from './cloudflare-legacy-history.mjs';
import { assessCutover, releaseFences, stageOperationalInventory, verifyRecovery } from './cloudflare-reconcile.mjs';

const sourceTables = {
  'state.projects': ['id'],
  'state.tags': ['id'],
  'state.actions': ['id'],
  'state.action_tags': ['action_id', 'tag_id'],
  'state.perspectives': ['id'],
  'state.catalog_identity_ledger': ['kind', 'identity'],
  'state.operations': ['operation_id'],
  'state.collaborations': ['id'],
  'state.collaboration_history': ['operation_id'],
  'state.client_names': ['client_id'],
  'identity.subjects': ['issuer', 'subject'],
};
const targetTables = {
  item_head: ['user_id', 'revision', 'epoch'],
  item_credentials: ['issuer', 'subject', 'channel', 'actor_id', 'actor_kind', 'version', 'enabled', 'can_write'],
  items: ['user_id', 'id', 'type', 'parent_id', 'project_id', 'status', 'title_key', 'revision', 'body'],
  comments: ['user_id', 'item_id', 'id', 'created_at', 'revision', 'body'],
  tags: ['user_id', 'id', 'parent_id', 'title_key', 'revision', 'body'],
  tag_assignments: ['user_id', 'item_id', 'tag_id', 'revision'],
  perspectives: ['user_id', 'id', 'revision', 'body', 'view'],
  operation_receipts: ['user_id', 'operation_id', 'revision', 'canonical_payload', 'actor_id', 'actor_kind', 'committed_at', 'undo_of', 'delta'],
  item_outbox: ['user_id', 'revision', 'epoch', 'enqueued_at'],
  item_versions: ['user_id', 'entity', 'entity_key', 'revision'],
  legacy_records: ['user_id', 'source_table', 'source_key', 'body'],
  item_subscriptions: ['user_id', 'id', 'generation', 'enabled', 'after_revision', 'receiver_id'],
  item_deliveries: ['user_id', 'subscription_id', 'generation', 'epoch', 'revision', 'delivered_at'],
  migration_fences: ['user_id', 'epoch', 'released_at', 'evidence_sha256'],
  imported_operation_ids: ['user_id', 'operation_id'],
  item_dead_letters: ['user_id', 'epoch', 'revision', 'attempt', 'received_at', 'requested_at', 'enqueued_at'],
};
const digest = input => createHash('sha256').update(input).digest('hex');
const exactKeys = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
const compare = (left, right) => left < right ? -1 : left > right ? 1 : 0;
const sorted = rows => [...rows].sort((a, b) => compare(canonical(a), canonical(b)));
const counts = tables => Object.fromEntries(Object.entries(tables).map(([name, rows]) => [name, rows.length]));
const emptyTables = () => Object.fromEntries(Object.keys(targetTables).map(name => [name, []]));
const emptyTargetGuard = "INSERT INTO item_head (user_id,revision,epoch) SELECT '',-1,'' WHERE "
  + Object.keys(targetTables).map(table => 'EXISTS(SELECT 1 FROM ' + table + ')').join(' OR ');

function requiredText(value) {
  if (typeof value !== 'string' || !value.length || value.length > 4096)
    throw new Error('missing_or_invalid_key');
  return value;
}

function decodeText(value) {
  if (typeof value !== 'string') throw new Error('invalid_encoded_text');
  const decoded = JSON.parse(value);
  if (typeof decoded !== 'string') throw new Error('invalid_encoded_text');
  return decoded;
}

function integer(value) {
  if ((typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/u.test(value)))
      || !Number.isSafeInteger(Number(value)) || Number(value) < 0) throw new Error('invalid_source_integer');
  return Number(value);
}

function time(value) {
  const result = instant(value);
  if (result === null) throw new Error('required_timestamp_missing');
  return result;
}

function metadata(row) {
  return { id: id(row.id), revision: integer(row.revision), created_at: time(row.created_at), updated_at: time(row.updated_at) };
}

function ref(value) {
  return value === null ? null : id(value);
}

function legacyProject(row) {
  return {
    ...metadata(row), type: 'project', title: decodeText(row.name), description: decodeText(row.description),
    parent_id: ref(row.parent_id), project_id: null, status: 'active', order: integer(row.order), project_order: integer(row.order),
    notes: '', metadata: '', due_at: null, defer_until: null, flagged: false,
    provenance: { created_by: null, updated_by: null },
  };
}

function legacyAction(row) {
  function actor(kind, client) {
    if (kind === null && client === null) return null;
    if (!['client', 'user'].includes(kind) || (client !== null && typeof client !== 'string'))
      throw new Error('invalid_source_provenance');
    return { kind, id: client };
  }
  if (!['active', 'on-hold', 'completed', 'dropped'].includes(row.status) || typeof row.flagged !== 'boolean')
    throw new Error('invalid_action_state');
  return {
    ...metadata(row), type: 'action', title: decodeText(row.title), description: '',
    parent_id: ref(row.parent_id), project_id: ref(row.project_id), status: row.status,
    order: integer(row.order), project_order: null, notes: decodeText(row.notes), metadata: decodeText(row.metadata),
    due_at: instant(row.due_at), defer_until: instant(row.defer_until), flagged: row.flagged,
    provenance: {
      created_by: actor(row.created_by_kind, row.created_by_client_id),
      updated_by: actor(row.updated_by_kind, row.updated_by_client_id),
    },
  };
}

function legacyPerspective(row) {
  const base = { ...metadata(row), name: decodeText(row.name), description: decodeText(row.description) };
  const definition = JSON.parse(row.filter);
  const version = integer(row.definition_version);
  if (version === 1) return { type: 'action', definition: { ...base, definition_version: 1, filter: perspectiveFilter(definition) } };
  if (version === 2) return { type: 'action', definition: { ...base, definition_version: 2, query: normalizePerspectiveQuery(definition) } };
  throw new Error('unsupported_perspective_version');
}

function key(table, row) {
  const parts = sourceTables[table].map(column => requiredText(row[column]));
  return parts.length === 1 ? parts[0] : canonical(parts);
}

export function convertLegacy(transfer, manifest, { epoch, at }) {
  if (transfer.version !== 10 || manifest.version !== 1 || !exactKeys(transfer.tables, Object.keys(sourceTables))
      || !Object.values(transfer.tables).every(Array.isArray)
      || manifest.sha256 !== digest(JSON.stringify(transfer)) || canonical(manifest.counts) !== canonical(counts(transfer.tables)))
    throw new Error('transfer_manifest_mismatch');
  const tables = emptyTables();
  const owners = new Set(Object.values(transfer.tables).flatMap(rows => rows.map(row => requiredText(row.user_id))));
  if (owners.size !== 1) throw new Error(owners.size > 1 ? 'mixed_source_owners' : 'source_owner_missing');
  const [user] = owners;
  if (user.length > 512) throw new Error('invalid_source_owner');
  const allOperations = transfer.tables['state.operations'];
  const excludedOperations = excludedLegacyOperations(allOperations, transfer.tables['state.collaboration_history']);
  const excluded = {
    'state.collaborations': transfer.tables['state.collaborations'].length,
    'state.collaboration_history': transfer.tables['state.collaboration_history'].length,
    'state.operations': 0,
  };
  const snapshot = { items: [], tags: [], assignments: [], perspectives: [], comments: [], legacyPerspectives: [],
    revisions: [], rowRevision: 0, catalog: [] };
  const sourceKeys = new Set();
  for (const [table, rows] of Object.entries(transfer.tables)) {
    if (table === 'state.collaborations' || table === 'state.collaboration_history') continue;
    for (const row of rows) {
      const sourceKey = key(table, row);
      const unique = canonical([table, sourceKey]);
      if (sourceKeys.has(unique)) throw new Error('duplicate_source_identity');
      sourceKeys.add(unique);
      if (table === 'state.operations') {
        const after = integer(row.revision_after);
        if (after < 1 || integer(row.revision_before) !== after - 1) throw new Error('invalid_source_revision');
        snapshot.revisions.push(after);
        if (excludedOperations.has(row.operation_id)) excluded[table]++;
        else tables.imported_operation_ids.push({ user_id: user, operation_id: id(row.operation_id) });
        continue;
      }
      tables.legacy_records.push({ user_id: user, source_table: table, source_key: sourceKey, body: canonical(row) });
      if (table === 'state.actions') snapshot.items.push(legacyAction(row));
      if (table === 'state.projects') snapshot.items.push(legacyProject(row));
      if (table === 'state.tags') snapshot.tags.push({
        ...metadata(row), name: decodeText(row.name), description: decodeText(row.description),
        parent_id: ref(row.parent_id), order: integer(row.order),
      });
      if (table === 'state.action_tags') snapshot.assignments.push({ item_id: id(row.action_id), tag_id: id(row.tag_id), revision: integer(row.revision) });
      if (table === 'state.perspectives') {
        const view = legacyPerspective(row);
        snapshot.legacyPerspectives.push(view.definition);
        if (view.definition.definition_version === 2) snapshot.perspectives.push(view);
        else {
          const { filter, ...metadata } = view.definition;
          snapshot.perspectives.push({ type: view.type, definition: {
            ...metadata, definition_version: 2, query: normalizePerspectiveQuery(queryFromFilter(filter)),
          } });
        }
      }
      if (Object.hasOwn(row, 'revision')) snapshot.rowRevision = Math.max(snapshot.rowRevision, integer(row.revision));
      if (table === 'state.catalog_identity_ledger') snapshot.catalog.push({
        kind: row.kind, identity: row.identity, revision: integer(row.revision),
      });
    }
  }
  const evaluatedAt = time(at);
  const projection = [];
  if (snapshot.items.length !== new Set(snapshot.items.map(row => row.id)).size)
    throw new Error('action_project_id_collision');
  assertItemCollectionBudget(snapshot);
  validateItemSnapshot(snapshot);
  const revisions = snapshot.revisions.sort((left, right) => left - right);
  const head = revisions.at(-1) ?? 0;
  if (head < snapshot.rowRevision || revisions.some((revision, index) => index > 0 && revision !== revisions[index - 1] + 1))
    throw new Error('source_watermark_mismatch');
  tables.item_head.push({ user_id: user, revision: head, epoch: requiredText(epoch) });
  tables.migration_fences.push({ user_id: user, epoch, released_at: null, evidence_sha256: null });
  for (const row of snapshot.items) {
    tables.items.push({ user_id: user, id: row.id, type: row.type, parent_id: row.parent_id, project_id: row.project_id,
      status: row.status, title_key: JSON.stringify(row.title), revision: row.revision, body: canonical(row) });
  }
  for (const row of snapshot.tags) tables.tags.push({
    user_id: user, id: row.id, parent_id: row.parent_id, title_key: JSON.stringify(row.name), revision: row.revision, body: canonical(row),
  });
  for (const row of snapshot.assignments) tables.tag_assignments.push({ user_id: user, ...row });
  for (const perspective of snapshot.perspectives) {
    const { view: perspectiveView, ...body } = perspective;
    tables.perspectives.push({
      user_id: user, id: perspective.definition.id, revision: perspective.definition.revision, body: canonical(body), view: perspectiveView ?? null,
    });
  }
  const legacy = {
    revision: head, actions: snapshot.items.filter(item => item.type === 'action'),
    projects: snapshot.items.filter(item => item.type === 'project').map(item => ({ ...item, name: item.title })),
    tags: snapshot.tags, action_tags: snapshot.assignments.map(row => ({ action_id: row.item_id, tag_id: row.tag_id, revision: row.revision })),
    perspectives: snapshot.legacyPerspectives, catalog_identity_ledger: snapshot.catalog,
  };
  validateGraph(legacy);
  for (const [index, perspective] of snapshot.perspectives.entries()) {
    const def = snapshot.legacyPerspectives[index];
    const before = (def.definition_version === 1
      ? perspectiveActions(legacy, evaluatedAt, def.filter)
      : evaluatePerspective(legacy, evaluatedAt, def.query)).map(item => item.id).sort();
    const after = evaluateItemPerspective(snapshot, perspective, evaluatedAt).map(item => item.id).sort();
    if (canonical(before) !== canonical(after)) throw new Error('perspective_projection_mismatch');
    projection.push({ user, id: def.id, ids: after });
  }

  return { tables, sourceSha256: manifest.sha256, excluded, projectionSha256: digest(canonical(sorted(projection))), at };
}

async function createEmptyDatabase(path) {
  const file = await open(path, 'wx', 0o600);
  await file.close();
  const database = new DatabaseSync(path);
  try {
    for (const migration of ['0001_items.sql', '0002_event_delivery.sql', '0003_migration_safety.sql', '0004_imported_operation_reservations.sql', '0005_item_only_legacy_archive.sql', '0006_imported_operation_ids.sql', '0007_cutover_fence_generation.sql', '0008_comments.sql', '0009_perspective_view.sql'])
      database.exec(await readFile(new URL('../db/d1/migrations/' + migration, import.meta.url), 'utf8'));
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

export function readTables(database) {
  const tables = emptyTables();
  for (const [table, columns] of Object.entries(targetTables)) {
    tables[table] = sorted(database.prepare('SELECT ' + columns.join(',') + ' FROM ' + table).all());
  }
  return tables;
}

function tableDigests(tables) {
  return Object.fromEntries(Object.entries(tables).map(([key, rows]) => [key, digest(canonical(sorted(rows)))]));
}

export function writeTables(database, tables) {
  assertSingleOwner(tables);
  database.exec('BEGIN IMMEDIATE');
  try {
    database.exec('PRAGMA defer_foreign_keys=ON');
    for (const [table, columns] of Object.entries(targetTables)) {
      if (database.prepare('SELECT 1 FROM ' + table + ' LIMIT 1').get()) throw new Error('target_not_empty');
      const insert = database.prepare('INSERT INTO ' + table + ' (' + columns.join(',') + ') VALUES ('
        + columns.map(() => '?').join(',') + ')');
      for (const row of tables[table]) {
        if (!exactKeys(row, columns)) throw new Error('target_shape_mismatch');
        insert.run(...columns.map(column => row[column]));
      }
    }
    if (database.prepare('PRAGMA foreign_key_check').all().length
        || canonical(tableDigests(readTables(database))) !== canonical(tableDigests(tables))) throw new Error('readback_mismatch');
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

function readConsistent(database) {
  database.exec('BEGIN');
  try {
    const tables = readTables(database);
    database.exec('COMMIT');
    return tables;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

function backupManifest(data) {
  const evidence = { counts: counts(data.tables), table_digests: tableDigests(data.tables) };
  return { sha256: digest(canonical({ version: data.version, ...evidence })), ...evidence };
}

export async function captureD1Backup(database) {
  const session = database.withSession('first-primary');
  const tables = Object.entries(targetTables);
  const results = await session.batch(tables.map(([table, columns]) =>
    session.prepare('SELECT ' + columns.join(',') + ' FROM ' + table)));
  return createBackup(Object.fromEntries(tables.map(([table], index) => [table, sorted(results[index].results)])));
}

export async function checkEmptyD1CutoverTarget(database) {
  const checks = Object.entries(targetTables).map(([table, columns]) => {
    const selected = table === 'migration_fences' ? [...columns, 'generation'] : columns;
    return 'EXISTS(SELECT rowid,' + selected.join(',') + ' FROM ' + table + ')';
  });
  const observed = await database.withSession('first-primary')
    .prepare('SELECT (' + checks.join(' OR ') + ') AS has_rows').first();
  if (observed?.has_rows === 1) throw new Error('target_not_empty');
  if (observed?.has_rows !== 0) throw new Error('d1_query_failed');
}

export async function readFencedD1Tables(session) {
  const tables = emptyTables();
  for (const [table, columns] of Object.entries(targetTables)) {
    const keys = 'rowid AS transfer_rowid';
    const widths = session.prepare('SELECT ' + keys + ', length(CAST(json_array(' + columns.join(',')
      + ') AS BLOB)) AS bytes FROM ' + table + ' WHERE rowid>? ORDER BY rowid LIMIT 100');
    const values = session.prepare('SELECT ' + keys + ',' + columns.join(',')
      + ' FROM ' + table + ' WHERE rowid>? AND rowid<=? ORDER BY rowid');
    let last = 0;
    for (;;) {
      const { results: sizes } = await widths.bind(last).all();
      if (!sizes.length) break;
      let bytes = 0;
      const page = [];
      for (const row of sizes) {
        const width = row.bytes + 256;
        if (width > D1_TRANSFER_BATCH_BYTES) throw new Error('d1_readback_row_too_large');
        if (bytes + width > D1_TRANSFER_BATCH_BYTES) break;
        bytes += width;
        page.push(row.transfer_rowid);
      }
      const end = page.at(-1);
      const { results } = await values.bind(last, end).all();
      if (results.length !== page.length || results.some((row, index) => row.transfer_rowid !== page[index]))
        throw new Error('d1_readback_mismatch');
      for (const { transfer_rowid: ignored, ...row } of results) {
        if (ignored <= last) throw new Error('d1_readback_mismatch');
        tables[table].push(row);
      }
      last = end;
    }
  }
  return createBackup(tables);
}

function assertSingleOwner(tables) {
  if (!exactKeys(tables, Object.keys(targetTables))) throw new Error('invalid_target_tables');
  const [head] = tables.item_head;
  if (tables.item_head.length !== 1 || typeof head?.user_id !== 'string' || !head.user_id || head.user_id.length > 512)
    throw new Error('invalid_owner_head');
  for (const [table, columns] of Object.entries(targetTables)) {
    if (!tables[table].every(row => exactKeys(row, columns)
        && (!columns.includes('user_id') || row.user_id === head.user_id)))
      throw new Error('invalid_owner_rows');
  }
  if (tables.legacy_records.some(excludedLegacyArchiveRecord)) throw new Error('excluded_legacy_archive_data');
  return head;
}

export function createBackup(tables) {
  assertSingleOwner(tables);
  const data = { version: 5, tables };
  return { data, manifest: backupManifest(data) };
}

export function verifyBackup({ data, manifest }) {
  if (data?.version !== 5 || !exactKeys(data.tables, Object.keys(targetTables))
      || !Object.values(data.tables).every(Array.isArray)
      || canonical(backupManifest(data)) !== canonical(manifest)) throw new Error('backup_manifest_mismatch');
  assertSingleOwner(data.tables);
  return data;
}

export function stageCutover(source, { epoch, at }) {
  const { tables, excluded } = convertLegacy(source.transfer, source.manifest, { epoch, at });
  const { findings, excluded: operationalExclusions } = stageOperationalInventory(tables, source);
  return { tables, findings, excluded: { ...excluded, ...operationalExclusions } };
}

export function compareCutover(source, backup, at) {
  const { tables: candidate } = verifyBackup(backup);
  const { tables, findings, excluded } = stageCutover(source, { epoch: candidate.item_head[0].epoch, at });
  return {
    sourceSha256: digest(canonical(source)), targetSha256: backup.manifest.sha256,
    findings: assessCutover(tables, candidate, findings), excluded,
  };
}

export function compareRecovery({ backup, credential_ledger, observed_head }, restored) {
  const { tables: candidate } = verifyBackup(restored);
  const expected = restoreBackup(backup, credential_ledger, candidate.item_head[0].epoch);
  return {
    sourceSha256: digest(canonical({ backup: backup.manifest, credential_ledger, observed_head })),
    targetSha256: restored.manifest.sha256,
    findings: verifyRecovery(expected, candidate, observed_head, verifyBackup(backup).tables),
  };
}

const D1_TRANSFER_BATCH_BYTES = 768_000;

function transferRowBytes(row) {
  // Include request framing and SQL overhead in the estimate for bound values.
  return Buffer.byteLength(JSON.stringify(row)) + 128;
}

function* transferChunks(rows, maxRows = Infinity) {
  let chunk = [], bytes = 0;
  for (const row of rows) {
    const width = transferRowBytes(row);
    if (chunk.length && (chunk.length === maxRows || bytes + width > D1_TRANSFER_BATCH_BYTES)) {
      yield { rows: chunk, bytes };
      chunk = [];
      bytes = 0;
    }
    chunk.push(row);
    bytes += width;
  }
  if (chunk.length) yield { rows: chunk, bytes };
}

function boundInsert(session, table, columns, rows) {
  const bindings = rows.flatMap(row => columns.map(column => row[column]));
  const values = '(' + columns.map(() => '?').join(',') + ')';
  return session.prepare('INSERT INTO ' + table + ' (' + columns.join(',') + ') VALUES '
    + rows.map(() => values).join(',')).bind(...bindings);
}

function orderD1TransferRows(table, rows) {
  let key, parents;
  switch (table) {
    case 'items':
      key = row => row.id;
      parents = row => [row.parent_id, row.project_id];
      break;
    case 'tags':
      key = row => row.id;
      parents = row => [row.parent_id];
      break;
    case 'comments':
      key = row => canonical([row.item_id, row.id]);
      parents = () => [];
      break;
    case 'operation_receipts':
      key = row => row.operation_id;
      parents = row => [row.undo_of];
      break;
    default: return rows;
  }
  const dependents = new Map(rows.map(row => [key(row), []]));
  if (dependents.size !== rows.length) throw new Error('d1_transfer_duplicate_identity');
  const pending = new Map();
  const ready = [];
  for (const row of rows) {
    const refs = new Set(parents(row).filter(ref => ref !== null));
    pending.set(key(row), refs.size);
    if (!refs.size) ready.push(row);
    for (const ref of refs) {
      if (!dependents.has(ref)) throw new Error('d1_transfer_missing_parent');
      dependents.get(ref).push(row);
    }
  }
  for (const row of ready) for (const child of dependents.get(key(row))) {
    const childKey = key(child);
    const count = pending.get(childKey) - 1;
    pending.set(childKey, count);
    if (count === 0) ready.push(child);
  }
  if (ready.length !== rows.length) throw new Error('d1_transfer_dependency_cycle');
  return ready;
}

async function verifyD1TransferTable(session, table, columns, rows) {
  // Rowids follow the insert order in this fresh staging database. The bookmark
  // carries the session's writes across the successive reads.
  const read = 'SELECT rowid AS transfer_rowid, ' + columns.join(',') + ' FROM ' + table
    + ' WHERE rowid>? ORDER BY rowid LIMIT ?';
  let last = 0;
  for (const page of transferChunks(rows)) {
    const [{ results }] = await session.batch([session.prepare(read).bind(last, page.rows.length)]);
    if (results.length !== page.rows.length) throw new Error('d1_readback_mismatch');
    for (const [index, { transfer_rowid, ...row }] of results.entries()) {
      if (!Number.isSafeInteger(transfer_rowid) || transfer_rowid <= last
        || canonical(row) !== canonical(page.rows[index])) throw new Error('d1_readback_mismatch');
      last = transfer_rowid;
    }
  }
  const [{ results }] = await session.batch([session.prepare(read).bind(last, 1)]);
  if (results.length) throw new Error('d1_readback_mismatch');
}

async function stageD1Backup(session, tables) {
  const [head] = tables.item_head;
  const fence = tables.migration_fences.find(row => row.epoch === head.epoch && row.released_at === null
    && row.evidence_sha256 === null);
  if (!fence) throw new Error('d1_large_backup_requires_fence');
  const rows = Object.fromEntries(Object.entries(tables).map(([table, entries]) => [table, orderD1TransferRows(table, entries)]));
  rows.migration_fences = [fence, ...rows.migration_fences.filter(row => row !== fence)];
  const credentialBytes = rows.item_credentials.reduce((sum, row) => sum + transferRowBytes(row), 0);
  if (credentialBytes > D1_TRANSFER_BATCH_BYTES) throw new Error('d1_transfer_credentials_too_large');

  await session.batch([
    session.prepare(emptyTargetGuard),
    boundInsert(session, 'item_head', targetTables.item_head, [head]),
    boundInsert(session, 'migration_fences', targetTables.migration_fences, [fence]),
  ]);
  for (const [table, columns] of Object.entries(targetTables)) {
    if (table === 'item_head' || table === 'item_credentials') continue;
    const entries = table === 'migration_fences' ? rows[table].slice(1) : rows[table];
    let statements = [], requestBytes = 0;
    for (const chunk of transferChunks(entries, Math.floor(100 / columns.length))) {
      if (statements.length && requestBytes + chunk.bytes > D1_TRANSFER_BATCH_BYTES) {
        await session.batch(statements);
        statements = [];
        requestBytes = 0;
      }
      statements.push(boundInsert(session, table, columns, chunk.rows));
      requestBytes += chunk.bytes;
    }
    if (statements.length) await session.batch(statements);
  }
  // No application credentials are present while an interrupted import or a
  // readback mismatch can leave partial business data in this isolated target.
  for (const [table, columns] of Object.entries(targetTables))
    await verifyD1TransferTable(session, table, columns, table === 'item_credentials' ? [] : rows[table]);
  if (rows.item_credentials.length) {
    const columns = targetTables.item_credentials;
    const statements = [...transferChunks(rows.item_credentials, Math.floor(100 / columns.length))]
      .map(chunk => boundInsert(session, 'item_credentials', columns, chunk.rows));
    const result = await session.batch([...statements,
      session.prepare('SELECT ' + columns.join(',') + ' FROM item_credentials ORDER BY rowid')]);
    if (!sameD1TransferRows(result.at(-1).results, rows.item_credentials))
      throw new Error('d1_readback_mismatch');
  }
  return createBackup(Object.fromEntries(Object.entries(rows).map(([table, entries]) => [table, sorted(entries)])));
}

function sameD1TransferRows(left, right) {
  return left.length === right.length && left.every((row, index) => canonical(row) === canonical(right[index]));
}

export async function applyD1Backup(database, backup, { staged = false } = {}) {
  const tables = verifyBackup(backup).tables;
  const session = database.withSession('first-primary');
  const transferBytes = Object.values(tables).reduce(
    (total, rows) => total + rows.reduce((sum, row) => sum + transferRowBytes(row), 0), 0);
  if (staged || transferBytes > D1_TRANSFER_BATCH_BYTES) return stageD1Backup(session, tables);
  const statements = [
    session.prepare('PRAGMA defer_foreign_keys=ON'),
    session.prepare(emptyTargetGuard),
  ];
  for (const [table, columns] of Object.entries(targetTables))
    for (const chunk of transferChunks(tables[table], Math.floor(100 / columns.length)))
      statements.push(boundInsert(session, table, columns, chunk.rows));
  await session.batch(statements);
  const readback = await captureD1Backup(database);
  if (canonical(readback.manifest.table_digests) !== canonical(tableDigests(tables)))
    throw new Error('d1_readback_mismatch');
  return readback;
}

export function d1ImportSql(backup) {
  const tables = verifyBackup(backup).tables;
  const literal = value => {
    if (value === null) return 'NULL';
    if (Number.isSafeInteger(value)) return String(value);
    if (typeof value !== 'string' || Buffer.from(value, 'utf8').toString('utf8') !== value)
      throw new Error('invalid_sql_value');
    return "CAST(X'" + Buffer.from(value, 'utf8').toString('hex') + "' AS TEXT)";
  };
  const statements = ['PRAGMA defer_foreign_keys=ON;', emptyTargetGuard + ';'];
  for (const [table, columns] of Object.entries(targetTables)) for (const row of tables[table]) {
    if (!exactKeys(row, columns)) throw new Error('target_shape_mismatch');
    const statement = 'INSERT INTO ' + table + ' (' + columns.join(',') + ') VALUES (' + columns.map(column => literal(row[column])).join(',') + ');';
    if (Buffer.byteLength(statement) > 100_000) throw new Error('sql_statement_budget_exceeded');
    statements.push(statement);
  }
  return statements.join('\n') + '\n';
}

export function restoreBackup(backup, ledger, epoch) {
  const tables = verifyBackup(backup).tables;
  const [head] = tables.item_head;
  if (head.epoch === epoch || tables.migration_fences.some(row => row.epoch === epoch))
    throw new Error('recovery_epoch_reused');
  if (!exactKeys(ledger, ['owner_id', 'credentials']) || ledger.owner_id !== head.user_id || !Array.isArray(ledger.credentials))
    throw new Error('invalid_current_credentials');
  const key = row => canonical([row.issuer, row.subject, row.channel]);
  const current = new Map();
  for (const row of ledger.credentials) {
    if (!exactKeys(row, targetTables.item_credentials) || current.has(key(row)))
      throw new Error('invalid_current_credentials');
    current.set(key(row), row);
  }
  for (const row of tables.item_credentials) {
    const replacement = current.get(key(row));
    if (replacement && (replacement.version < row.version
        || (replacement.version === row.version && canonical(replacement) !== canonical(row))))
      throw new Error('stale_credential');
    if (!replacement) current.set(key(row), { ...row, version: row.version + 1, enabled: 0 });
  }
  return {
    ...tables,
    item_credentials: [...current.values()],
    item_head: [{ ...head, epoch: requiredText(epoch) }],
    migration_fences: [...tables.migration_fences, { user_id: head.user_id, epoch, released_at: null, evidence_sha256: null }],
    item_subscriptions: tables.item_subscriptions.map(row => ({ ...row, enabled: 0, generation: row.generation + 1 })),
  };
}

async function readJson(path) { return JSON.parse(await readFile(path, 'utf8')); }
async function writeJson(path, output) { await writeFile(path, JSON.stringify(output), { flag: 'wx', mode: 0o600 }); }

async function run([command, source, target, input, option, ...excess]) {
  if (!source || !target || excess.length) throw new Error('expected_command_source_target');
  if (command === 'convert' && input && option === undefined) {
    const { tables, ...audit } = convertLegacy(await readJson(source), await readJson(source + '.manifest.json'), { epoch: randomUUID(), at: input });
    const database = await createEmptyDatabase(target);
    try { writeTables(database, tables); } finally { database.close(); }
    await writeJson(target + '.manifest.json', { ...audit, counts: counts(tables), table_digests: tableDigests(tables) });
  } else if (command === 'stage' && input && option === undefined) {
    const staged = stageCutover(await readJson(source), { epoch: randomUUID(), at: input });
    const database = await createEmptyDatabase(target);
    try { writeTables(database, staged.tables); } finally { database.close(); }
    await writeJson(target + '.findings.json', staged.findings);
  } else if (['assess', 'assess-recovery', 'release', 'release-recovery'].includes(command) && input
      && (option || command === 'assess-recovery')) {
    const dossier = await readJson(source);
    const candidate = await readJson(input);
    const signoff = command.startsWith('release') ? await readJson(option) : null;
    const check = command.endsWith('recovery')
      ? compareRecovery(dossier, candidate)
      : compareCutover(dossier, candidate, signoff?.evaluated_at ?? option);
    if (!signoff) await writeJson(target, check);
    else {
      const tables = releaseFences(verifyBackup(candidate).tables, check, signoff, new Date().toISOString());
      await writeJson(target, createBackup(tables));
    }
  } else if (command === 'backup' && input === undefined) {
    const database = new DatabaseSync(source, { readOnly: true });
    try { await writeJson(target, createBackup(readConsistent(database))); } finally { database.close(); }
  } else if (command === 'sql' && input === undefined) {
    await writeFile(target, d1ImportSql(await readJson(source)), { flag: 'wx', mode: 0o600 });
  } else if (command === 'restore' && input && option === undefined) {
    const tables = restoreBackup(await readJson(source), await readJson(input), randomUUID());
    const database = await createEmptyDatabase(target);
    try { writeTables(database, tables); } finally { database.close(); }
  } else throw new Error('unknown_transfer_command');
  console.log(JSON.stringify({ status: 'ok', operation: command }));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await run(process.argv.slice(2)).catch(error => {
    const code = /^[a-z][a-z0-9_]{2,79}$/u.test(error.message) ? error.message : 'cloudflare_transfer_failed';
    console.error(JSON.stringify({ status: 'failed', code }));
    process.exitCode = 1;
  });
}
