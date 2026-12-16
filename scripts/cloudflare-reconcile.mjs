import { createHash } from 'node:crypto';
import { canonical, instant } from '../lib/domain/core.ts';
import { operationalColumns, operationalInventorySeal, operationalSchema } from './legacy-operational-inventory.mjs';

const keyOf = (user, table, key) => canonical([user, table, key]);
const terminalDelivery = new Set(['delivered', 'stopped', 'failed', 'exhausted']);
const runtimeOnly = ['identity.sessions', 'identity.login_attempts'];
const numericColumns = new Set(['revision', 'generation', 'size', 'cursor', 'position', 'subscription_generation', 'attempts']);
const text = value => typeof value === 'string' && value.length > 0;
const number = value => Number.isSafeInteger(value) && value >= 0;
const sorted = rows => rows.map(canonical).sort();
const sameRows = (left, right) => canonical(sorted(left)) === canonical(sorted(right));
const sha256 = value => createHash('sha256').update(canonical(value)).digest('hex');

function projection(raw, table, columns) {
  if (!raw || typeof raw !== 'object' || Object.keys(raw).length !== columns.length || !columns.every(key => Object.hasOwn(raw, key)))
    throw new Error('unknown_operational_columns');
  const row = Object.fromEntries(columns.map(key => {
    const value = raw[key];
    if (numericColumns.has(key)) {
      const n = typeof value === 'string' && /^\d+$/u.test(value) ? Number(value) : value;
      if (!number(n)) throw new Error('invalid_operational_number');
      return [key, n];
    }
    if (key === 'expires_at') {
      if (value === null && table === 'state.webhook_subscriptions') return [key, null];
      const at = instant(value);
      if (!at) throw new Error('invalid_operational_timestamp');
      return [key, at];
    }
    if (!text(value)) throw new Error('invalid_operational_text');
    return [key, value];
  }));
  return row;
}

export function assessOperationalInventory(source) {
  const { transfer, manifest, inventory } = source;
  const findings = [];
  const records = [];
  const add = (code, user = null, key = null, approval = false) => findings.push({ code, user, key, approval });
  if (inventory?.version !== 1 || inventory.sourceSha256 !== manifest.sha256) {
    add('inventory_source_mismatch');
    return { findings, records };
  }
  const census = Object.keys(transfer.tables).concat(Object.keys(operationalColumns), runtimeOnly).sort();
  if (!Array.isArray(inventory.census) || canonical([...inventory.census].sort()) !== canonical(census))
    add('unclassified_catalog_difference');
  if (!inventory.tables || canonical(Object.keys(inventory.tables).sort()) !== canonical(Object.keys(operationalColumns).sort())) {
    add('unclassified_operational_table');
    return { findings, records };
  }
  if (!Object.values(inventory.tables).every(Array.isArray)
      || canonical(inventory.seal ?? null) !== canonical(operationalInventorySeal(inventory.tables)))
    add('operational_inventory_seal_mismatch');
  const expectedSchema = Object.fromEntries(Object.entries(operationalSchema).map(([table, cols]) => [table, [...cols].sort()]));
  if (canonical(inventory.schema ?? null) !== canonical(expectedSchema)) add('unclassified_operational_columns');
  const at = instant(inventory.at);
  if (!at) throw new Error('inventory_timestamp_required');
  const rows = new Map();
  for (const [table, columns] of Object.entries(operationalColumns)) {
    const byKey = new Map();
    rows.set(table, byKey);
    if (!Array.isArray(inventory.tables[table])) {
      add('unclassified_operational_rows', null, table);
      continue;
    }
    for (const raw of inventory.tables[table]) {
      let row;
      try { row = projection(raw, table, columns); }
      catch { add('unclassified_operational_row', null, table); continue; }
      const sourceKey = table === 'state.mcp_subscriptions'
        ? canonical([row.connection_id, row.resource]) : row[columns[1]];
      const primary = canonical([row.user_id, sourceKey]);
      if (byKey.has(primary)) { add('duplicate_operational_key', row.user_id, sourceKey); continue; }
      byKey.set(primary, row);
      records.push({ user_id: row.user_id, source_table: table, source_key: sourceKey, body: canonical(row) });
    }
  }
  const subscriptions = rows.get('state.webhook_subscriptions');
  const batches = rows.get('state.webhook_batches');
  const positions = new Map();
  for (const row of rows.get('state.mcp_subscriptions').values()) {
    const key = canonical([row.connection_id, row.resource]);
    if (!['action-state://current', 'action-state://assigned'].includes(row.resource))
      add('unclassified_mcp_resource', row.user_id, key);
    else if (row.expires_at > at) add('active_mcp_subscription', row.user_id, key);
  }
  for (const row of subscriptions.values()) {
    if (row.generation < 1 || !['active', 'stopped'].includes(row.state) || (row.state === 'active' && !row.expires_at))
      add('unclassified_webhook_subscription', row.user_id, row.id);
    else if (row.state === 'active' && row.expires_at > at) add('active_webhook_subscription', row.user_id, row.id);
  }
  for (const row of rows.get('state.webhook_deliveries').values()) {
    const batchKey = canonical([row.user_id, row.batch_id]);
    const subscription = subscriptions.get(canonical([row.user_id, row.subscription_id]));
    if (!batches.has(batchKey) || !subscription || row.subscription_generation < 1 || row.subscription_generation > subscription.generation)
      add('orphan_operational_delivery', row.user_id, row.id);
    const used = positions.get(batchKey) ?? new Set();
    if (used.has(row.position)) add('duplicate_delivery_position', row.user_id, row.id);
    used.add(row.position);
    positions.set(batchKey, used);
    if (row.state === 'pending') add('pending_webhook_delivery', row.user_id, row.id);
    else if (!terminalDelivery.has(row.state)) add('unclassified_delivery_state', row.user_id, row.id);
    else if (row.state !== 'delivered') add('undelivered_terminal_webhook', row.user_id, row.id, true);
  }
  for (const [key, row] of batches) {
    const used = positions.get(key);
    if (row.size < 1 || row.cursor > row.size || !['enqueued', 'not_enqueued'].includes(row.enqueue_state)
        || used?.size !== row.size || [...used].some(position => position >= row.size))
      add('delivery_batch_mismatch', row.user_id, row.id);
    else if (row.cursor !== row.size) add('undrained_webhook_batch', row.user_id, row.id);
  }
  return { findings, records };
}

export function stageOperationalInventory(expected, source) {
  const { findings, records } = assessOperationalInventory(source);
  const users = new Set(expected.user_heads.map(row => row.user_id));
  for (const row of records) {
    if (!users.has(row.user_id)) findings.push({ code: 'operational_owner_missing', user: row.user_id, key: row.source_key, approval: false });
    else expected.legacy_records.push(row);
  }
  const watermarks = new Map(expected.user_heads.map(row => [row.user_id, row.revision]));
  for (const record of records) {
    if (record.source_table === 'state.webhook_batches' && JSON.parse(record.body).revision > (watermarks.get(record.user_id) ?? Infinity))
      findings.push({ code: 'operational_watermark_ahead', user: record.user_id, key: record.source_key, approval: false });
  }
  return findings;
}

export function assessCutover(expected, candidate, findings) {
  const diffs = [...findings];
  for (const table of Object.keys(expected)) {
    if (table === 'admissions') continue;
    if (!sameRows(expected[table], candidate[table])) diffs.push({ code: 'target_table_mismatch', key: table, user: null, approval: false });
  }
  for (const record of expected.legacy_undo_candidates) {
    if (['identity_change', 'catalog_or_assignment', 'unsupported_delta', 'atomic_budget', 'item_model_conflict'].includes(record.disposition))
      diffs.push({ code: 'legacy_undo_' + record.disposition, user: record.user_id, key: record.operation_id, approval: true });
  }
  for (const link of expected.legacy_collaboration_links) {
    if (link.blocks_conversion)
      diffs.push({ code: 'legacy_collaboration_read_only', user: link.user_id, key: link.collaboration_id, approval: true });
  }
  return diffs;
}

export function verifyRecovery(expected, candidate, observedHeads, source) {
  const findings = [];
  for (const table of Object.keys(expected)) {
    if (!sameRows(expected[table], candidate[table]))
      findings.push({ code: 'recovery_table_mismatch', key: table, user: null, approval: false });
  }
  const restored = candidate.user_heads.map(({ user_id, revision }) => ({ user_id, revision }));
  if (!Array.isArray(observedHeads) || !sameRows(restored, observedHeads))
    findings.push({ code: 'recovery_watermark_mismatch', key: null, user: null, approval: false });
  const delivered = new Set(source.item_deliveries.map(row => canonical([
    row.user_id, row.epoch, row.revision, row.subscription_id, row.generation,
  ])));
  const subscriptions = new Map();
  for (const row of source.item_subscriptions) {
    if (!row.enabled) continue;
    const existing = subscriptions.get(row.user_id) ?? [];
    existing.push(row);
    subscriptions.set(row.user_id, existing);
  }
  for (const event of source.item_outbox) for (const sub of subscriptions.get(event.user_id) ?? []) {
    if (event.revision <= sub.after_revision) continue;
    const key = canonical([event.user_id, event.epoch, event.revision, sub.id, sub.generation]);
    if (!delivered.has(key))
      findings.push({ code: 'recovery_delivery_unverified', key, user: event.user_id, approval: true });
  }
  return findings;
}

export function releaseFences(candidate, { sourceSha256, targetSha256, findings }, signoff, at) {
  if (!signoff || signoff.source_sha256 !== sourceSha256 || signoff.target_sha256 !== targetSha256
      || signoff.old_write_paths_fenced !== true || !Array.isArray(signoff.decisions))
    throw new Error('cutover_signoff_mismatch');
  const approvals = new Set(signoff.decisions.map(({ user, code, key, reason }) => {
    if (!text(reason) || !text(code) || !text(user) || !text(key)) throw new Error('invalid_cutover_decision');
    return keyOf(user, code, key);
  }));
  if (approvals.size !== signoff.decisions.length) throw new Error('duplicate_cutover_decision');
  const expected = new Set(findings.filter(row => row.approval).map(row => keyOf(row.user, row.code, row.key)));
  if (findings.some(row => !row.approval) || approvals.size !== expected.size || [...expected].some(key => !approvals.has(key)))
    throw new Error('cutover_blocked');
  const watermark = new Map(candidate.user_heads.map(row => [row.user_id, row.epoch]));
  if (candidate.migration_fences.filter(row => row.released_at === null && watermark.get(row.user_id) === row.epoch).length !== watermark.size)
    throw new Error('cutover_fence_missing');
  const evidence = sha256({ sourceSha256, targetSha256, findings, signoff });
  return {
    ...candidate,
    migration_fences: candidate.migration_fences.map(row => watermark.get(row.user_id) === row.epoch
      ? { ...row, released_at: at, evidence_sha256: evidence } : row),
  };
}
