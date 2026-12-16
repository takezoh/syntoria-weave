import type { Item, ItemActor, ItemPerspective, ItemReceipt, ItemSnapshot, ItemThreadPost } from '../data/types';

export type ItemHead = Readonly<{ revision: number; epoch: string }>;
export type StoredItemReceipt = Readonly<{ payload: string; receipt: ItemReceipt }>;
export type ItemAdmission = Readonly<{
  issuer: string;
  subject: string;
  channel: 'web' | 'mcp';
  user: string;
  version: number;
  canWrite: boolean;
  actor: ItemActor;
}>;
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

export interface UserItemStore {
  head(): Promise<ItemHead>;
  page(after: string, limit: number, inbox: boolean): Promise<ItemPage>;
  thread(item: string, after: string, limit: number): Promise<readonly ItemThreadPost[]>;
  perspectives(): Promise<readonly ItemPerspective[]>;
  snapshot(postItem?: string, undoTarget?: ItemReceipt): Promise<ItemMutationState>;
  receipt(operation: string): Promise<StoredItemReceipt | null>;
  legacyReceipt(operation: string): Promise<{ payload: string; result: unknown } | null>;
  history(after: number, through: number | null, limit: number, expiresBefore: string): Promise<ItemHistory>;
  commit(commit: ItemCommit): Promise<void>;
}
