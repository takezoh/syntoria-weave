import { canonical, id } from '../lib/domain/core.ts';
import { persistedCollaboration } from '../lib/domain/collaboration.ts';
import { planItemUndo } from '../lib/domain/item.ts';
import { undo, validateDelta } from '../lib/domain/operations.ts';

function legacyActionFields(item) {
  const { type, description, project_order, provenance, ...action } = item;
  return { action, fields: { type, description, project_order, provenance } };
}

export function legacyActionView(item) {
  return legacyActionFields(item).action;
}

export function projectLegacyCollaboration(row) {
  const value = persistedCollaboration(JSON.parse(row.body));
  if (value.id !== row.id || value.action_id !== row.action_id || value.revision !== Number(row.revision))
    throw new Error('collaboration_identity_mismatch');
  const requiresDecision = value.progress === 'running' || value.progress === 'waiting' || value.stop_requested
    || value.outcome === 'unknown' || (['pending', 'changes_requested', 'deferred', 'accepted'].includes(value.decision)
      && value.progress === 'not_started');
  return {
    link: { user_id: row.user_id, collaboration_id: id(row.id), legacy_item_id: value.action_id,
      blocks_conversion: Number(requiresDecision) },
    requiresDecision,
  };
}

export function validateOverlappingReceipts(operations, collaborationOperations) {
  for (const operation of operations) {
    const history = collaborationOperations.get(operation.operation_id);
    if (!history) continue;
    if (Number(operation.revision_after) !== Number(history.revision)
        || typeof operation.canonical_payload !== 'string' || operation.canonical_payload !== history.canonical_payload
        || !sameReceiptBody(operation.result, history.result) || !sameReceiptBody(operation.delta, history.delta)) {
      throw new Error('legacy_receipt_mismatch');
    }
  }
}

function sameReceiptBody(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  try { return canonical(JSON.parse(left)) === canonical(JSON.parse(right)); }
  catch { return false; }
}

export function classifyLegacyUndo(rows, collaborationOperations, snapshot, items, now) {
  const undone = new Set(rows.map(row => row.undo_of).filter(value => value !== null));
  const byItem = new Map(items.map(item => [item.id, item]));
  const make = (row, disposition, body = null) => ({
    user_id: row.user_id, operation_id: id(row.operation_id), disposition, body,
  });

  return rows.map(row => {
    if (row.undo_of !== null || undone.has(row.operation_id)) return make(row, 'already_compensated');
    if (collaborationOperations.has(row.operation_id)) return make(row, 'collaboration_receipt');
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
