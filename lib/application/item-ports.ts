import type { Item, ItemActor, ItemPerspective, ItemReceipt, ItemSnapshot, ItemThreadPost } from '../data/types';

export type ItemHead = Readonly<{ revision: number; epoch: string; write_fenced: number; fence_generation: number }>;
export type StoredItemReceipt = Readonly<{ payload: string; receipt: ItemReceipt }>;
export type ItemAccess = Readonly<{ canWrite: boolean; actor: ItemActor }>;
export type ItemPage = Readonly<{
  head: ItemHead;
  items: readonly Item[];
}>;
export type ItemMutationState = Readonly<{
  head: ItemHead;
  snapshot: ItemSnapshot;
  targetVersions: readonly string[];
  alreadyUndone: boolean;
}>;
export type ItemHistory = Readonly<{
  head: ItemHead;
  oldest: number | null;
  changes: readonly ItemReceipt[];
}>;
export type ItemCommit = Readonly<{ expected: ItemHead; stored: StoredItemReceipt }>;

export interface ItemStore {
  head(): Promise<ItemHead>;
  page(after: string, limit: number, inbox: boolean): Promise<ItemPage>;
  thread(item: string, after: string, limit: number): Promise<readonly ItemThreadPost[]>;
  perspectives(): Promise<readonly ItemPerspective[]>;
  tags(): Promise<Pick<ItemSnapshot, 'tags' | 'assignments'> & { revision: number }>;
  snapshot(postItems?: readonly string[], undoTarget?: ItemReceipt): Promise<ItemMutationState>;
  receipt(operation: string): Promise<StoredItemReceipt | null>;
  hasImportedOperation(operation: string): Promise<boolean>;
  history(after: number, through: number | null, limit: number, expiresBefore: string): Promise<ItemHistory>;
  commit(commit: ItemCommit): Promise<void>;
}
