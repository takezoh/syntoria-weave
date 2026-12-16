import type { Item, ItemActor, ItemDelta, ItemPerspective, ItemReceipt, ItemSnapshot, ItemThreadPost } from '../data/types';

export type ItemHead = Readonly<{ revision: number; epoch: string; write_fenced: number }>;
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
export type ImportedOperation = Readonly<{
  disposition: string;
  plan: Readonly<{ changes: readonly ItemDelta[]; references: readonly Item[] }> | null;
}>;
export type ItemCommit = Readonly<{ expected: ItemHead; stored: StoredItemReceipt }>;

export interface UserItemStore {
  head(): Promise<ItemHead>;
  page(after: string, limit: number, inbox: boolean): Promise<ItemPage>;
  thread(item: string, after: string, limit: number): Promise<readonly ItemThreadPost[]>;
  perspectives(): Promise<readonly ItemPerspective[]>;
  snapshot(postItem?: string, undoTarget?: ItemReceipt, legacyUndoOf?: string): Promise<ItemMutationState>;
  receipt(operation: string): Promise<StoredItemReceipt | null>;
  importedOperation(operation: string): Promise<ImportedOperation | null>;
  hasImportedItemRestriction(item: string, conversion: boolean): Promise<boolean>;
  history(after: number, through: number | null, limit: number, expiresBefore: string): Promise<ItemHistory>;
  commit(commit: ItemCommit): Promise<void>;
}
