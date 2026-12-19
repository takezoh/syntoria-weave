import type {EntityDelta, Item, ItemFeedReceipt, ItemPerspective, ItemReceipt, ItemTagAssignment, ItemComment, Tag} from '../../data/types';

export type {ItemFeedReceipt, ItemReceipt} from '../../data/types';
import type {UiPreview, UiResult} from './types';

/** Pure mapping from committed Item receipts to the widget's result and change feed. No effects, no clock. */
export type ItemOperationLookup = Readonly<{status: 'committed'; receipt: ItemReceipt} | {status: 'imported' | 'unknown'}>;
export type ItemChangesPage = Readonly<{changes: readonly ItemFeedReceipt[]; oldest_revision: number | null; has_more: boolean; next_cursor: string}>;

/** Undo availability the feed shows. The server decides the conflict and the feed reports it. */
export type UndoStatus = 'available' | 'undone' | 'not_undoable' | 'conflict';

/** One feed line: a committed receipt with its Item deltas grouped by record kind. */
export type ChangeFeedItem = Readonly<{
  operation_id: string;
  revision_before: number;
  revision_after: number;
  committed_at: string;
  undo_of: string | null;
  undone_by: string | null;
  actor_kind: 'user' | 'bot';
  changes: Readonly<{
    actions: readonly EntityDelta<Item>[];
    projects: readonly EntityDelta<Item>[];
    tags: readonly EntityDelta<Tag>[];
    assignments: readonly EntityDelta<ItemTagAssignment>[];
    perspectives: readonly EntityDelta<ItemPerspective>[];
  }>;
  undo: Readonly<{status: UndoStatus}>;
}>;

export type ChangeFeedPage = Readonly<{
  head_revision: number;
  oldest_revision: number | null;
  next_before_revision: number | null;
  changes: readonly ChangeFeedItem[];
}>;

/** Converts a committed Item receipt into the widget's result: changed Items, comments and resolved creations. */
export function receiptResult(receipt: ItemReceipt): UiResult {
  const changedIds: string[] = [];
  const actions: {id: string}[] = [];
  const comments: ItemComment[] = [];
  const resolved: {project?: {id: string; created: boolean}; tag?: {id: string; created: boolean}} = {};
  for (const row of receipt.changes) {
    if (row.table === 'items') {
      const item = (row.after ?? row.before)!;
      if (item.type === 'action') {
        changedIds.push(item.id);
        if (!row.before && row.after) actions.push({id: item.id});
      } else if (!row.before && row.after) resolved.project = {id: item.id, created: true};
    } else if (row.table === 'comments' && row.after) comments.push(row.after);
    else if (row.table === 'tags' && !row.before && row.after) resolved.tag = {id: row.after.id, created: true};
  }
  return {
    operationId: receipt.operation_id,
    changedIds,
    resolved: {...(actions.length ? {actions} : {}), ...resolved},
    ...(comments.length ? {comments} : {}),
  };
}

/** Result for a command that needed no Item commit, such as resolving an existing catalog record. */
export function resolvedOnlyResult(operationId: string, resolved: UiResult['resolved']): UiResult {
  return {operationId, changedIds: [], resolved};
}

export function previewResult(expectedRevision: number, kind: string, payload: Record<string, unknown>, warnings: readonly {id: string; due_at: string}[] = []): UiPreview {
  return {expectedRevision, kind, payload, warnings};
}

/** Maps an operation lookup to the widget's check result. Imported and unknown IDs were not applied here. */
export function operationStatusResult(lookup: ItemOperationLookup): {status: 'applied' | 'not_observed'; result?: UiResult} {
  return lookup.status === 'committed'
    ? {status: 'applied', result: receiptResult(lookup.receipt)}
    : {status: 'not_observed'};
}

/** Splits one receipt's deltas by record kind. Comments have no feed line and are skipped. */
function feedChanges(receipt: ItemReceipt): ChangeFeedItem['changes'] {
  const actions: EntityDelta<Item>[] = [];
  const projects: EntityDelta<Item>[] = [];
  const tags: EntityDelta<Tag>[] = [];
  const assignments: EntityDelta<ItemTagAssignment>[] = [];
  const perspectives: EntityDelta<ItemPerspective>[] = [];
  for (const delta of receipt.changes) {
    if (delta.table === 'items') {
      const isAction = delta.before?.type === 'action' || delta.after?.type === 'action';
      (isAction ? actions : projects).push({before: delta.before ?? null, after: delta.after ?? null});
    } else if (delta.table === 'tags') tags.push({before: delta.before ?? null, after: delta.after ?? null});
    else if (delta.table === 'assignments') assignments.push({before: delta.before ?? null, after: delta.after ?? null});
    else if (delta.table === 'perspectives') perspectives.push({before: delta.before ?? null, after: delta.after ?? null});
  }
  return {actions, projects, tags, assignments, perspectives};
}

/**
 * The newest-first feed from retained receipts. A later receipt that names this operation as its undo means
 * it was undone; an undo itself cannot be undone. Everything else is available, and the server refuses the
 * Undo when a later edit conflicts.
 */
export function changeFeedPage(receipts: readonly ItemFeedReceipt[], head: number, before: number | null, limit: number): ChangeFeedPage {
  const newestFirst = [...receipts].sort((a, b) => b.revision - a.revision);
  const undoneBy = new Map<string, string>();
  for (const receipt of receipts) if (receipt.undo_of) undoneBy.set(receipt.undo_of, receipt.operation_id);
  const eligible = newestFirst.filter(receipt => before === null || receipt.revision < before);
  const shown = eligible.slice(0, limit);
  return {
    head_revision: head,
    oldest_revision: receipts.length ? Math.min(...receipts.map(receipt => receipt.revision)) : null,
    next_before_revision: eligible.length > limit ? shown[shown.length - 1].revision : null,
    changes: shown.map(receipt => {
      const undoneById = undoneBy.get(receipt.operation_id) ?? null;
      const status: UndoStatus = undoneById !== null ? 'undone' : receipt.undo_of ? 'not_undoable' : receipt.undo_conflict ? 'conflict' : 'available';
      return {
        operation_id: receipt.operation_id,
        revision_before: receipt.revision - 1,
        revision_after: receipt.revision,
        committed_at: receipt.committed_at,
        undo_of: receipt.undo_of,
        undone_by: undoneById,
        actor_kind: receipt.actor.kind,
        changes: feedChanges(receipt),
        undo: {status},
      };
    }),
  };
}

export type {Tag};
