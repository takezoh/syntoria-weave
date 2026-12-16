import { canonical, id } from '../lib/domain/core.ts';
import { planItemUndo } from '../lib/domain/item.ts';
import { undo, validateDelta } from '../lib/domain/operations.ts';

function legacyActionFields(item) {
  const { type, description, project_order, provenance, ...action } = item;
  return { action, fields: { type, description, project_order, provenance } };
}

export function legacyActionView(item) {
  return legacyActionFields(item).action;
}

function receiptObject(encoded) {
  try {
    const value = JSON.parse(encoded);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // A malformed receipt cannot be classified safely.
  }
  throw new Error('invalid_legacy_receipt');
}

export function isCollaborationReceipt(operation) {
  const { name } = receiptObject(operation.canonical_payload);
  return name === 'propose_collaboration' || name === 'update_collaboration'
    || Object.hasOwn(receiptObject(operation.result), 'collaboration_id');
}

export function excludedLegacyOperations(operations, collaborationHistory) {
  const excluded = new Set(collaborationHistory.map(row => row.operation_id));
  const undo = new Map();
  for (const row of operations) {
    if (!excluded.has(row.operation_id) && isCollaborationReceipt(row)) excluded.add(row.operation_id);
    if (row.undo_of === null) continue;
    if (!undo.has(row.undo_of)) undo.set(row.undo_of, []);
    undo.get(row.undo_of).push(row.operation_id);
  }
  // The archive must not retain a compensating receipt that refers to an excluded operation.
  for (const operation of excluded)
    for (const reference of undo.get(operation) ?? []) excluded.add(reference);
  return excluded;
}

export function excludedLegacyOperationalRecord(table, row) {
  return ['state.webhook_subscriptions', 'state.webhook_batches', 'state.webhook_deliveries'].includes(table)
    || (table === 'state.mcp_subscriptions' && row.resource === 'action-state://assigned');
}

export function excludedLegacyArchiveRecord({ source_table: table, body }) {
  if (['state.collaborations', 'state.collaboration_history'].includes(table)) return true;
  if (table === 'state.operations') return isCollaborationReceipt(receiptObject(body));
  return excludedLegacyOperationalRecord(table, table === 'state.mcp_subscriptions' ? receiptObject(body) : {});
}

export function classifyLegacyUndo(rows, undone, snapshot, items, now) {
  const byItem = new Map(items.map(item => [item.id, item]));
  const make = (row, disposition, body = null) => ({
    user_id: row.user_id, operation_id: id(row.operation_id), disposition, body,
  });

  return rows.map(row => {
    if (row.undo_of !== null || undone.has(row.operation_id)) return make(row, 'already_compensated');
    let delta;
    try {
      delta = JSON.parse(row.delta);
      validateDelta(delta);
    } catch {
      return make(row, 'unsupported_delta');
    }
    if (!delta.actions.length) {
      return make(row, ['projects', 'tags', 'perspectives', 'action_tags'].some(table => delta[table].length)
        ? 'catalog_or_assignment' : 'no_change');
    }
    if (['projects', 'tags', 'perspectives', 'action_tags'].some(table => delta[table].length))
      return make(row, 'catalog_or_assignment');
    if (delta.actions.some(({ before, after }) => !before || !after || before.id !== after.id))
      return make(row, 'identity_change');
    if (delta.actions.length > 16) return make(row, 'atomic_budget');
    if (new Set(delta.actions.map(change => change.after.id)).size !== delta.actions.length)
      return make(row, 'unsupported_delta');
    let restored;
    try {
      restored = undo(snapshot, delta, now, Number(row.revision_after));
    } catch {
      return make(row, 'legacy_undo_conflict');
    }
    const byRestored = new Map(restored.actions.map(item => [item.id, item]));
    const references = new Set();
    const changes = [];
    for (const { before, after } of delta.actions) {
      const item = byItem.get(after.id);
      if (!item || canonical(legacyActionView(item)) !== canonical(after))
        return make(row, 'legacy_undo_conflict');
      for (const key of [before.parent_id, before.project_id, after.parent_id, after.project_id])
        if (key !== null) references.add(key);
      changes.push({
        table: 'items', before: { ...byRestored.get(item.id), ...legacyActionFields(item).fields }, after: item,
      });
    }
    try {
      planItemUndo({
        items, posts: [], tags: snapshot.tags, assignments: snapshot.action_tags.map(row => ({
          item_id: row.action_id, tag_id: row.tag_id, revision: row.revision,
        })), perspectives: snapshot.perspectives.map(definition => ({ definition, type: 'action' })),
      }, changes, { now, revision: snapshot.revision + 1, actor: { id: 'candidate', kind: 'user' } });
    } catch {
      return make(row, 'item_model_conflict');
    }
    const linked = [...references].sort().map(key => byItem.get(key));
    if (linked.some(row => !row)) return make(row, 'item_model_conflict');
    const body = canonical({ changes, references: linked });
    if (Buffer.byteLength(body) > 950_000) return make(row, 'atomic_budget');
    return make(row, 'convertible', body);
  });
}
