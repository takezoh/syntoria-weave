import { itemDeltaKey } from '../../lib/domain/item.ts';
import { fail } from '../../lib/domain/values.ts';

export function createFakeItemStore() {
  let head = { revision: 0, epoch: 'test-epoch', write_fenced: 0, fence_generation: 0 };
  let snapshot = { items: [], comments: [], tags: [], assignments: [], perspectives: [] };
  const receipts = new Map();
  const importedOperations = new Set();
  const versions = new Map();
  const events = [];
  let failure;

  function replace(rows, delta) {
    const key = itemDeltaKey(delta);
    const kept = rows.filter(row => itemDeltaKey({ table: delta.table, before: row }) !== key);
    return delta.after === null ? kept : [...kept, delta.after];
  }

  const store = {
    async head() { return { ...head }; },
    async page(after, limit, inbox) {
      const items = snapshot.items.filter(item => item.id > after && (!inbox
        || (item.type === 'action' && item.project_id === null && ['active', 'on-hold'].includes(item.status))));
      return { head: { ...head }, items: items.sort((a, b) => a.id.localeCompare(b.id)).slice(0, limit) };
    },
    async comments(item, afterId, limit) {
      if (!snapshot.items.some(row => row.id === item)) fail('not_found', 'Item does not exist.', 404);
      const rows = snapshot.comments.filter(comment => comment.item_id === item);
      let anchor = null;
      if (afterId) {
        anchor = rows.find(comment => comment.id === afterId) ?? null;
        if (!anchor) fail('not_found', 'Comment does not exist.', 404);
      }
      return rows.filter(comment => !anchor || comment.created_at > anchor.created_at
          || (comment.created_at === anchor.created_at && (comment.revision > anchor.revision
            || (comment.revision === anchor.revision && comment.id > anchor.id))))
        .sort((a, b) => a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1
          : a.revision - b.revision || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .slice(0, limit);
    },
    async perspectives() { return snapshot.perspectives; },
    async tags() {
      const tags = [...snapshot.tags].sort((a, b) => a.id.localeCompare(b.id));
      const assignments = [...snapshot.assignments].sort((a, b) =>
        a.item_id.localeCompare(b.item_id) || a.tag_id.localeCompare(b.tag_id));
      return { revision: head.revision, tags, assignments };
    },
    async snapshot(commentItems = [], undoTarget) {
      const target = undoTarget?.operation_id;
      return {
        head: { ...head },
        snapshot: { ...snapshot, comments: snapshot.comments.filter(comment => commentItems.includes(comment.item_id)) },
        targetVersions: [...versions].filter(([, revision]) => revision === undoTarget?.revision).map(([key]) => key),
        alreadyUndone: target !== undefined && [...receipts.values()].some(({ receipt }) =>
          receipt.undo_of === target),
      };
    },
    async receipt(operation) { return receipts.get(operation) ?? null; },
    async hasImportedOperation(operation) { return importedOperations.has(operation); },
    async history(after, through, limit, expiresBefore) {
      const history = [...receipts.values()].map(row => row.receipt);
      const oldest = history.find(row => row.revision > head.revision - 5000 &&
        (row.revision > head.revision - 100 || row.committed_at >= expiresBefore))?.revision ?? null;
      const changes = history
        .filter(row => row.revision > after && row.revision <= (through ?? head.revision)).slice(0, limit);
      const targetVersions = new Map(changes.map(row => [row.revision,
        [...versions].filter(([, revision]) => revision === row.revision).map(([key]) => key)]));
      return { head: { ...head }, oldest, changes, targetVersions };
    },
    async commit({ expected, stored }) {
      const { receipt } = stored;
      if (head.revision !== expected.revision || head.epoch !== expected.epoch || head.write_fenced
          || head.fence_generation !== expected.fence_generation || receipts.has(receipt.operation_id))
        throw new Error('Commit guard rejected the write.');
      if (failure === 'rollback') {
        failure = undefined;
        throw new Error('Synthetic failure before commit.');
      }
      const next = { ...snapshot };
      for (const delta of receipt.changes) {
        next[delta.table] = replace(next[delta.table], delta);
        versions.set(delta.table + ':' + itemDeltaKey(delta), receipt.revision);
      }
      snapshot = next;
      head = { ...head, revision: receipt.revision };
      receipts.set(receipt.operation_id, stored);
      events.push(receipt.revision);
      if (failure === 'lost') {
        failure = undefined;
        throw new Error('Synthetic lost commit response.');
      }
    },
  };
  return {
    store,
    reserveImportedOperation(operation) { importedOperations.add(operation); },
    rollbackNext() { failure = 'rollback'; },
    loseNextResponse() { failure = 'lost'; },
    events() { return [...events]; },
  };
}
