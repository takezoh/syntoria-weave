import type { ItemDelta, ItemSnapshot } from '../data/types';
import { fail } from './values';

export const MAX_ITEM_ROWS = 2_000;
export const MAX_ITEM_COLLECTION_BYTES = 4_000_000;
export const MAX_ITEM_CHANGES = 32;
export const MAX_ITEM_RECEIPT_BYTES = 1_000_000;

const encoder = new TextEncoder();
export const serializedItemBytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length;

export function assertItemCollectionBudget(snapshot: ItemSnapshot, changes: readonly ItemDelta[] = []) {
  for (const table of ['items', 'comments', 'tags', 'assignments', 'perspectives'] as const) {
    const touched = changes.filter(row => row.table === table);
    if (changes.length && !touched.length) continue;
    let count = snapshot[table].length;
    let bytes = table === 'assignments' ? 0 : snapshot[table].reduce((sum, row) => sum + serializedItemBytes(row), 0);
    for (const { before, after } of touched) {
      count += Number(after !== null) - Number(before !== null);
      if (table !== 'assignments') bytes += (after === null ? 0 : serializedItemBytes(after)) - (before === null ? 0 : serializedItemBytes(before));
    }
    if (count > MAX_ITEM_ROWS || bytes > MAX_ITEM_COLLECTION_BYTES)
      fail('state_too_large', 'This change exceeds the Item collection budget.', 413);
  }
}
