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

import { classifyLegacyUndo, legacyActionView, projectLegacyCollaboration, validateOverlappingReceipts } from './cloudflare-legacy-history.mjs';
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
  user_heads: ['user_id', 'revision', 'epoch'],
  admissions: ['issuer', 'subject', 'channel', 'user_id', 'actor_id', 'actor_kind', 'version', 'enabled', 'can_write'],
  items: ['user_id', 'id', 'type', 'parent_id', 'project_id', 'status', 'title_key', 'revision', 'body'],
  thread_posts: ['user_id', 'item_id', 'id', 'reply_to', 'revision', 'body'],
  tags: ['user_id', 'id', 'parent_id', 'title_key', 'revision', 'body'],
  tag_assignments: ['user_id', 'item_id', 'tag_id', 'revision'],
  perspectives: ['user_id', 'id', 'revision', 'body'],
  operation_receipts: ['user_id', 'operation_id', 'revision', 'canonical_payload', 'actor_id', 'actor_kind', 'committed_at', 'undo_of', 'delta', 'legacy_undo_of'],
  item_outbox: ['user_id', 'revision', 'epoch', 'enqueued_at'],
  item_versions: ['user_id', 'entity', 'entity_key', 'revision'],
  legacy_records: ['user_id', 'source_table', 'source_key', 'body'],
  item_subscriptions: ['user_id', 'id', 'generation', 'enabled', 'after_revision', 'receiver_id'],
  item_deliveries: ['user_id', 'subscription_id', 'generation', 'epoch', 'revision', 'delivered_at'],
  migration_fences: ['user_id', 'epoch', 'released_at', 'evidence_sha256'],
  legacy_collaboration_links: ['user_id', 'collaboration_id', 'legacy_item_id', 'blocks_conversion'],
  legacy_undo_candidates: ['user_id', 'operation_id', 'disposition', 'body'],
  item_dead_letters: ['user_id', 'epoch', 'revision', 'attempt', 'received_at', 'requested_at', 'enqueued_at'],
};
const digest = input => createHash('sha256').update(input).digest('hex');
const exactKeys = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
const compare = (left, right) => left < right ? -1 : left > right ? 1 : 0;
const sorted = rows => [...rows].sort((a, b) => compare(canonical(a), canonical(b)));
const counts = tables => Object.fromEntries(Object.entries(tables).map(([name, rows]) => [name, rows.length]));
const emptyTables = () => Object.fromEntries(Object.keys(targetTables).map(name => [name, []]));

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

function preserveArchivedOperationIds(tables) {
  const candidates = new Map(tables.legacy_undo_candidates.map(row => [canonical([row.user_id, row.operation_id]), row]));
  for (const [table, disposition] of [['state.operations', 'archive_only'], ['state.collaboration_history', 'collaboration_receipt']]) {
    for (const row of tables.legacy_records) {
      if (row.source_table !== table) continue;
      const key = canonical([row.user_id, row.source_key]);
      if (!candidates.has(key))
        candidates.set(key, { user_id: row.user_id, operation_id: row.source_key, disposition, body: null });
    }
  }
  return { ...tables, legacy_undo_candidates: [...candidates.values()] };
}

export function convertLegacy(transfer, manifest, { epoch, at }) {
  if (transfer.version !== 10 || manifest.version !== 1 || !exactKeys(transfer.tables, Object.keys(sourceTables))
      || !Object.values(transfer.tables).every(Array.isArray)
      || manifest.sha256 !== digest(JSON.stringify(transfer)) || canonical(manifest.counts) !== canonical(counts(transfer.tables)))
    throw new Error('transfer_manifest_mismatch');
  const tables = emptyTables();
  const users = new Map();
  const sourceKeys = new Set();
  for (const [table, rows] of Object.entries(transfer.tables)) {
    for (const row of rows) {
      const user = requiredText(row.user_id);
      const sourceKey = key(table, row);
      const unique = canonical([user, table, sourceKey]);
      if (sourceKeys.has(unique)) throw new Error('duplicate_source_identity');
      sourceKeys.add(unique);
      const group = users.get(user) ?? { items: [], tags: [], assignments: [], perspectives: [], posts: [], legacyPerspectives: [], revisions: [], rowRevision: 0, operations: [], collaborationOperations: new Map(), catalog: [] };
      users.set(user, group);
      tables.legacy_records.push({ user_id: user, source_table: table, source_key: sourceKey, body: canonical(row) });
      if (table === 'state.actions') group.items.push(legacyAction(row));
      if (table === 'state.projects') group.items.push(legacyProject(row));
      if (table === 'state.tags') group.tags.push({
        ...metadata(row), name: decodeText(row.name), description: decodeText(row.description),
        parent_id: ref(row.parent_id), order: integer(row.order),
      });
      if (table === 'state.action_tags') group.assignments.push({ item_id: id(row.action_id), tag_id: id(row.tag_id), revision: integer(row.revision) });
      if (table === 'state.perspectives') {
        const view = legacyPerspective(row);
        group.legacyPerspectives.push(view.definition);
        if (view.definition.definition_version === 2) group.perspectives.push(view);
        else {
          const { filter, ...metadata } = view.definition;
          group.perspectives.push({ type: view.type, definition: {
            ...metadata, definition_version: 2, query: normalizePerspectiveQuery(queryFromFilter(filter)),
          } });
        }
      }
      if (Object.hasOwn(row, 'revision')) group.rowRevision = Math.max(group.rowRevision, integer(row.revision));
      if (table === 'state.operations') {
        const after = integer(row.revision_after);
        if (after < 1 || integer(row.revision_before) !== after - 1) throw new Error('invalid_source_revision');
        group.revisions.push(after);
        group.operations.push(row);
      }
      if (table === 'state.catalog_identity_ledger') group.catalog.push({
        kind: row.kind, identity: row.identity, revision: integer(row.revision),
      });
      if (table === 'state.collaborations') tables.legacy_collaboration_links.push(projectLegacyCollaboration(row).link);
      if (table === 'state.collaboration_history') group.collaborationOperations.set(row.operation_id, row);
    }
  }
  const evaluatedAt = time(at);
  const projection = [];
  for (const [user, snapshot] of users) {
    validateOverlappingReceipts(snapshot.operations, snapshot.collaborationOperations);
    if (snapshot.items.length !== new Set(snapshot.items.map(row => row.id)).size)
      throw new Error('action_project_id_collision');
    assertItemCollectionBudget(snapshot);
    validateItemSnapshot(snapshot);
    const revisions = snapshot.revisions.sort((left, right) => left - right);
    const head = revisions.at(-1) ?? 0;
    if (head < snapshot.rowRevision || revisions.some((revision, index) => index > 0 && revision !== revisions[index - 1] + 1))
      throw new Error('source_watermark_mismatch');
    tables.user_heads.push({ user_id: user, revision: head, epoch: requiredText(epoch) });
    tables.migration_fences.push({ user_id: user, epoch, released_at: null, evidence_sha256: null });
    for (const row of snapshot.items) {
      tables.items.push({ user_id: user, id: row.id, type: row.type, parent_id: row.parent_id, project_id: row.project_id,
        status: row.status, title_key: JSON.stringify(row.title), revision: row.revision, body: canonical(row) });
    }
    for (const row of snapshot.tags) tables.tags.push({
      user_id: user, id: row.id, parent_id: row.parent_id, title_key: JSON.stringify(row.name), revision: row.revision, body: canonical(row),
    });
    for (const row of snapshot.assignments) tables.tag_assignments.push({ user_id: user, ...row });
    for (const view of snapshot.perspectives) tables.perspectives.push({
      user_id: user, id: view.definition.id, revision: view.definition.revision, body: canonical(view),
    });
    const legacy = {
      revision: head, actions: snapshot.items.filter(item => item.type === 'action').map(legacyActionView),
      projects: snapshot.items.filter(item => item.type === 'project').map(item => ({ ...item, name: item.title })),
      tags: snapshot.tags, action_tags: snapshot.assignments.map(row => ({ action_id: row.item_id, tag_id: row.tag_id, revision: row.revision })),
      perspectives: snapshot.legacyPerspectives, catalog_identity_ledger: snapshot.catalog,
    };
    validateGraph(legacy);
    tables.legacy_undo_candidates.push(...classifyLegacyUndo(snapshot.operations, snapshot.collaborationOperations, legacy,
      snapshot.items, evaluatedAt));
    for (const [index, perspective] of snapshot.perspectives.entries()) {
      const def = snapshot.legacyPerspectives[index];
      const before = (def.definition_version === 1
        ? perspectiveActions(legacy, evaluatedAt, def.filter)
        : evaluatePerspective(legacy, evaluatedAt, def.query)).map(item => item.id);
      const after = evaluateItemPerspective(snapshot, perspective, evaluatedAt).map(item => item.id);
      if (canonical(before) !== canonical(after)) throw new Error('perspective_projection_mismatch');
      projection.push({ user, id: def.id, ids: after });
    }
  }
  return { tables: preserveArchivedOperationIds(tables), sourceSha256: manifest.sha256, projectionSha256: digest(canonical(sorted(projection))), at };
}

async function createEmptyDatabase(path) {
  const file = await open(path, 'wx', 0o600);
  await file.close();
  const database = new DatabaseSync(path);
  try {
    for (const migration of ['0001_items.sql', '0002_event_delivery.sql', '0003_migration_safety.sql', '0004_imported_operation_reservations.sql'])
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
  return { sha256: digest(canonical(data)), counts: counts(data.tables), table_digests: tableDigests(data.tables) };
}

export async function captureD1Backup(database) {
  const session = database.withSession('first-primary');
  const tables = Object.entries(targetTables);
  const results = await session.batch(tables.map(([table, columns]) =>
    session.prepare('SELECT ' + columns.join(',') + ' FROM ' + table)));
  return createBackup(Object.fromEntries(tables.map(([table], index) => [table, sorted(results[index].results)])));
}

export function createBackup(tables) {
  const data = { version: 2, tables };
  return { data, manifest: backupManifest(data) };
}

function verifyBackup({ data, manifest }) {
  const all = Object.keys(targetTables);
  const added = ['migration_fences', 'legacy_collaboration_links', 'legacy_undo_candidates', 'item_dead_letters'];
  const keys = data?.version === 1 ? all.filter(table => !added.includes(table)) : all;
  if (![1, 2].includes(data?.version) || !exactKeys(data.tables, keys) || !Object.values(data.tables).every(Array.isArray)
      || canonical(backupManifest(data)) !== canonical(manifest)) throw new Error('backup_manifest_mismatch');
  const tables = data.version === 2 ? data.tables : {
    ...emptyTables(), ...data.tables,
    migration_fences: data.tables.user_heads.map(row => ({ user_id: row.user_id, epoch: row.epoch, released_at: null, evidence_sha256: null })),
    legacy_collaboration_links: data.tables.legacy_records.filter(row => row.source_table === 'state.collaborations')
      .map(row => projectLegacyCollaboration(JSON.parse(row.body)).link),
    operation_receipts: data.tables.operation_receipts.map(row => ({ ...row, legacy_undo_of: null })),
  };
  return { version: 2, tables };
}

export function inspectLegacyRecord(backup, { user, operation, canonicalPayload, collaboration }) {
  const { tables } = verifyBackup(backup);
  const records = tables.legacy_records.filter(row => row.user_id === requiredText(user));
  if (operation !== undefined && collaboration === undefined && typeof canonicalPayload === 'string') {
    const key = id(operation);
    const record = records.find(row => row.source_key === key && row.source_table === 'state.operations')
      ?? records.find(row => row.source_key === key && row.source_table === 'state.collaboration_history');
    if (!record) return { status: 'unknown' };
    const archived = JSON.parse(record.body);
    if (canonicalPayload !== archived.canonical_payload) throw new Error('legacy_receipt_payload_mismatch');
    const candidate = tables.legacy_undo_candidates.find(row => row.user_id === user && row.operation_id === operation);
    return { status: 'committed', result: JSON.parse(archived.result), migration_undo_disposition: candidate?.disposition ?? 'archive_only' };
  }
  if (operation === undefined && collaboration !== undefined && canonicalPayload === undefined) {
    const key = id(collaboration);
    const record = records.find(row => row.source_key === key && row.source_table === 'state.collaborations');
    if (!record) return { status: 'unknown' };
    const history = records.filter(row => row.source_table === 'state.collaboration_history').map(row => JSON.parse(row.body))
      .filter(row => row.collaboration_id === key).sort((a, b) => Number(a.revision) - Number(b.revision));
    return { status: 'archived', record: JSON.parse(record.body), history };
  }
  throw new Error('invalid_legacy_record_selector');
}

export function stageCutover(source, { epoch, at }) {
  const { tables } = convertLegacy(source.transfer, source.manifest, { epoch, at });
  const findings = stageOperationalInventory(tables, source);
  return { tables, findings };
}

export function compareCutover(source, backup, at) {
  const { tables: candidate } = verifyBackup(backup);
  const epochs = new Set(candidate.user_heads.map(row => row.epoch));
  if (epochs.size > 1) throw new Error('mixed_migration_epochs');
  const { tables, findings } = stageCutover(source, { epoch: epochs.values().next().value ?? 'empty', at });
  return {
    sourceSha256: digest(canonical(source)), targetSha256: backup.manifest.sha256,
    findings: assessCutover(tables, candidate, findings),
  };
}

export function compareRecovery({ backup, admissions, observed_heads }, restored) {
  const { tables: candidate } = verifyBackup(restored);
  const epochs = new Set(candidate.user_heads.map(row => row.epoch));
  if (epochs.size > 1) throw new Error('mixed_recovery_epochs');
  const expected = restoreBackup(backup, admissions, epochs.values().next().value ?? 'empty');
  return {
    sourceSha256: digest(canonical({ backup: backup.manifest, admissions, observed_heads })),
    targetSha256: restored.manifest.sha256,
    findings: verifyRecovery(expected, candidate, observed_heads, verifyBackup(backup).tables),
  };
}

export async function applyD1Backup(database, backup) {
  const tables = preserveArchivedOperationIds(verifyBackup(backup).tables);
  const session = database.withSession('first-primary');
  const populated = Object.keys(targetTables).map(table => 'EXISTS(SELECT 1 FROM ' + table + ')').join(' OR ');
  const statements = [
    session.prepare('PRAGMA defer_foreign_keys=ON'),
    session.prepare("INSERT INTO user_heads (user_id,revision,epoch) SELECT '',-1,'' WHERE " + populated),
  ];
  for (const [table, columns] of Object.entries(targetTables)) {
    const width = Math.floor(100 / columns.length);
    for (let start = 0; start < tables[table].length; start += width) {
      const rows = tables[table].slice(start, start + width);
      if (!rows.every(row => exactKeys(row, columns))) throw new Error('target_shape_mismatch');
      const bindings = rows.flatMap(row => columns.map(column => row[column]));
      const values = '(' + columns.map(() => '?').join(',') + ')';
      statements.push(session.prepare('INSERT INTO ' + table + ' (' + columns.join(',') + ') VALUES '
        + rows.map(() => values).join(',')).bind(...bindings));
    }
  }
  await session.batch(statements);
  const readback = await captureD1Backup(database);
  if (canonical(readback.manifest.table_digests) !== canonical(tableDigests(tables)))
    throw new Error('d1_readback_mismatch');
  return readback;
}

export function d1ImportSql(backup) {
  const tables = preserveArchivedOperationIds(verifyBackup(backup).tables);
  const literal = value => {
    if (value === null) return 'NULL';
    if (Number.isSafeInteger(value)) return String(value);
    if (typeof value !== 'string' || Buffer.from(value, 'utf8').toString('utf8') !== value)
      throw new Error('invalid_sql_value');
    return "CAST(X'" + Buffer.from(value, 'utf8').toString('hex') + "' AS TEXT)";
  };
  const statements = ['PRAGMA defer_foreign_keys=ON;'];
  for (const [table, columns] of Object.entries(targetTables)) for (const row of tables[table]) {
    if (!exactKeys(row, columns)) throw new Error('target_shape_mismatch');
    const statement = 'INSERT INTO ' + table + ' (' + columns.join(',') + ') VALUES (' + columns.map(column => literal(row[column])).join(',') + ');';
    if (Buffer.byteLength(statement) > 100_000) throw new Error('sql_statement_budget_exceeded');
    statements.push(statement);
  }
  return statements.join('\n') + '\n';
}

export function restoreBackup(backup, admissions, epoch) {
  const data = { tables: preserveArchivedOperationIds(verifyBackup(backup).tables) };
  if (data.tables.user_heads.some(row => row.epoch === epoch) || data.tables.migration_fences.some(row => row.epoch === epoch))
    throw new Error('recovery_epoch_reused');
  const users = new Set(data.tables.user_heads.map(row => row.user_id));
  const key = row => canonical([row.issuer, row.subject, row.channel]);
  const current = new Map();
  if (!Array.isArray(admissions)) throw new Error('invalid_current_admissions');
  for (const row of admissions) {
    if (!exactKeys(row, targetTables.admissions) || !users.has(row.user_id) || current.has(key(row)))
      throw new Error('invalid_current_admissions');
    current.set(key(row), row);
  }
  for (const row of data.tables.admissions) {
    const replacement = current.get(key(row));
    if (replacement && (replacement.user_id !== row.user_id || replacement.version < row.version
        || (replacement.version === row.version && canonical(replacement) !== canonical(row))))
      throw new Error('stale_or_reassigned_admission');
    if (!replacement) current.set(key(row), { ...row, version: row.version + 1, enabled: 0 });
  }
  return {
    ...data.tables,
    admissions: [...current.values()],
    user_heads: data.tables.user_heads.map(row => ({ ...row, epoch: requiredText(epoch) })),
    migration_fences: [...data.tables.migration_fences,
      ...data.tables.user_heads.map(row => ({ user_id: row.user_id, epoch, released_at: null, evidence_sha256: null }))],
    item_subscriptions: data.tables.item_subscriptions.map(row => ({ ...row, enabled: 0, generation: row.generation + 1 })),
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
  } else if (command === 'inspect-legacy' && input && option === undefined) {
    await writeJson(target, inspectLegacyRecord(await readJson(source), await readJson(input)));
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
