function receiptObject(encoded) {
  try {
    const value = JSON.parse(encoded);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // A malformed receipt cannot be classified safely.
  }
  throw new Error('invalid_legacy_receipt');
}

function isCollaborationReceipt(operation) {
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
  if (['state.collaborations', 'state.collaboration_history', 'state.operations'].includes(table)) return true;
  return excludedLegacyOperationalRecord(table, table === 'state.mcp_subscriptions' ? receiptObject(body) : {});
}
