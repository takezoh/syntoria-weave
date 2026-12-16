import { createHash, randomUUID } from 'node:crypto';
import { open, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { canonical, id, instant, perspectiveActions, perspectiveFilter, validateGraph } from '../lib/domain/core.ts';
import { evaluateItemPerspective, validateItemSnapshot } from '../lib/domain/item.ts';
import { evaluatePerspective, normalizePerspectiveQuery } from '../lib/domain/perspective-query.ts';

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
  operation_receipts: ['user_id', 'operation_id', 'revision', 'canonical_payload', 'actor_id', 'actor_kind', 'committed_at', 'undo_of', 'delta'],
  item_outbox: ['user_id', 'revision', 'epoch', 'enqueued_at'],
  item_versions: ['user_id', 'entity', 'entity_key', 'revision'],
  legacy_records: ['user_id', 'source_table', 'source_key', 'body'],
  item_subscriptions: ['user_id', 'id', 'generation', 'enabled', 'after_revision', 'receiver_id'],
  item_deliveries: ['user_id', 'subscription_id', 'generation', 'epoch', 'revision', 'delivered_at'],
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
      const group = users.get(user) ?? { items: [], tags: [], assignments: [], perspectives: [], posts: [], revisions: [], rowRevision: 0 };
      users.set(user, group);
      tables.legacy_records.push({ user_id: user, source_table: table, source_key: sourceKey, body: canonical(row) });
      if (table === 'state.actions') group.items.push(legacyAction(row));
      if (table === 'state.projects') group.items.push(legacyProject(row));
      if (table === 'state.tags') group.tags.push({
        ...metadata(row), name: decodeText(row.name), description: decodeText(row.description),
        parent_id: ref(row.parent_id), order: integer(row.order),
      });
      if (table === 'state.action_tags') group.assignments.push({ item_id: id(row.action_id), tag_id: id(row.tag_id), revision: integer(row.revision) });
      if (table === 'state.perspectives') group.perspectives.push(legacyPerspective(row));
      if (Object.hasOwn(row, 'revision')) group.rowRevision = Math.max(group.rowRevision, integer(row.revision));
      if (table === 'state.operations') {
        const after = integer(row.revision_after);
        if (after < 1 || integer(row.revision_before) !== after - 1) throw new Error('invalid_source_revision');
        group.revisions.push(after);
      }
    }
  }
  const evaluatedAt = time(at);
  const projection = [];
  for (const [user, snapshot] of users) {
    if (snapshot.items.length !== new Set(snapshot.items.map(row => row.id)).size)
      throw new Error('action_project_id_collision');
    validateItemSnapshot(snapshot);
    const revisions = snapshot.revisions.sort((left, right) => left - right);
    const head = revisions.at(-1) ?? 0;
    if (head < snapshot.rowRevision || revisions.some((revision, index) => index > 0 && revision !== revisions[index - 1] + 1))
      throw new Error('source_watermark_mismatch');
    tables.user_heads.push({ user_id: user, revision: head, epoch: requiredText(epoch) });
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
      revision: head, actions: snapshot.items.filter(item => item.type === 'action'),
      projects: snapshot.items.filter(item => item.type === 'project').map(item => ({ ...item, name: item.title })),
      tags: snapshot.tags, action_tags: snapshot.assignments.map(row => ({ action_id: row.item_id, tag_id: row.tag_id, revision: row.revision })),
      perspectives: snapshot.perspectives.map(view => view.definition), catalog_identity_ledger: [],
    };
    validateGraph(legacy);
    for (const perspective of snapshot.perspectives) {
      const def = perspective.definition;
      const before = (def.definition_version === 1
        ? perspectiveActions(legacy, evaluatedAt, def.filter)
        : evaluatePerspective(legacy, evaluatedAt, def.query)).map(item => item.id);
      const after = evaluateItemPerspective(snapshot, perspective, evaluatedAt).map(item => item.id);
      if (canonical(before) !== canonical(after)) throw new Error('perspective_projection_mismatch');
      projection.push({ user, id: def.id, ids: after });
    }
  }
  return { tables, sourceSha256: manifest.sha256, projectionSha256: digest(canonical(sorted(projection))), at };
}

async function createEmptyDatabase(path) {
  const file = await open(path, 'wx', 0o600);
  await file.close();
  const database = new DatabaseSync(path);
  try {
    for (const migration of ['0001_items.sql', '0002_event_delivery.sql'])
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

export function createBackup(tables) {
  const data = { version: 1, tables };
  return { data, manifest: { sha256: digest(canonical(data)), counts: counts(tables), table_digests: tableDigests(tables) } };
}

function verifyBackup({ data, manifest }) {
  if (data?.version !== 1 || !exactKeys(data.tables, Object.keys(targetTables)) || !Object.values(data.tables).every(Array.isArray)
      || canonical(createBackup(data.tables).manifest) !== canonical(manifest)) throw new Error('backup_manifest_mismatch');
  return data;
}

export function d1ImportSql(backup) {
  const { tables } = verifyBackup(backup);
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
    statements.push('INSERT INTO ' + table + ' (' + columns.join(',') + ') VALUES (' + columns.map(column => literal(row[column])).join(',') + ');');
  }
  return statements.join('\n') + '\n';
}

export function restoreBackup(backup, admissions, epoch) {
  const data = verifyBackup(backup);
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
    item_subscriptions: data.tables.item_subscriptions.map(row => ({ ...row, enabled: 0, generation: row.generation + 1 })),
  };
}

async function readJson(path) { return JSON.parse(await readFile(path, 'utf8')); }
async function writeJson(path, output) { await writeFile(path, JSON.stringify(output), { flag: 'wx', mode: 0o600 }); }

async function run([command, source, target, input, ...excess]) {
  if (!source || !target || excess.length) throw new Error('expected_command_source_target');
  if (command === 'convert') {
    if (!input) throw new Error('explicit_evaluation_instant_required');
    const { tables, ...audit } = convertLegacy(await readJson(source), await readJson(source + '.manifest.json'), { epoch: randomUUID(), at: input });
    const database = await createEmptyDatabase(target);
    try { writeTables(database, tables); } finally { database.close(); }
    await writeJson(target + '.manifest.json', { ...audit, counts: counts(tables), table_digests: tableDigests(tables) });
  } else if (command === 'backup' && input === undefined) {
    const database = new DatabaseSync(source, { readOnly: true });
    try { await writeJson(target, createBackup(readConsistent(database))); } finally { database.close(); }
  } else if (command === 'sql' && input === undefined) {
    await writeFile(target, d1ImportSql(await readJson(source)), { flag: 'wx', mode: 0o600 });
  } else if (command === 'restore' && input) {
    const tables = restoreBackup(await readJson(source), await readJson(input), randomUUID());
    const database = await createEmptyDatabase(target);
    try { writeTables(database, tables); } finally { database.close(); }
  } else throw new Error('expected_convert_backup_sql_or_restore');
  console.log(JSON.stringify({ status: 'ok', operation: command }));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await run(process.argv.slice(2)).catch(() => {
    console.error(JSON.stringify({ status: 'failed', code: 'cloudflare_transfer_failed' }));
    process.exitCode = 1;
  });
}
