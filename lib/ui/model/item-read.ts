import type {EntityDelta, Item, ItemDelta, ItemPerspective, ItemReceipt, ItemTagAssignment, Tag} from '../../data/types';
import type {ItemRead} from './item-projection';

/** Replaces, adds or removes the rows a receipt changed, keeping the store's key order so the result equals a fresh read. */
function mutate<T>(rows: readonly T[], deltas: readonly EntityDelta<T>[], key: (row: T) => string): readonly T[] {
  if (!deltas.length) return rows;
  const next = new Map(rows.map(row => [key(row), row]));
  for (const {before, after} of deltas) {
    if (after === null) {
      if (before !== null) next.delete(key(before));
    } else next.set(key(after), after);
  }
  return [...next.values()].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

const deltasOf = <T extends ItemDelta['table']>(receipt: ItemReceipt, table: T) =>
  receipt.changes.filter((delta): delta is Extract<ItemDelta, {table: T}> => delta.table === table);

/**
 * The read after one committed receipt, or null when the receipt is not the very next revision after the read.
 * Revisions are contiguous, so a non-adjacent receipt means the read is stale and must be read again.
 * Thread posts are not part of the read and are ignored.
 */
export function applyReceiptToRead(read: ItemRead, receipt: ItemReceipt): ItemRead | null {
  if (receipt.revision !== read.revision + 1) return null;
  return {
    revision: receipt.revision,
    items: mutate<Item>(read.items, deltasOf(receipt, 'items'), row => row.id),
    tags: mutate<Tag>(read.tags, deltasOf(receipt, 'tags'), row => row.id),
    assignments: mutate<ItemTagAssignment>(read.assignments, deltasOf(receipt, 'assignments'), row => row.item_id + '\u0000' + row.tag_id),
    perspectives: mutate<ItemPerspective>(read.perspectives, deltasOf(receipt, 'perspectives'), row => row.definition.id),
  };
}
