import { decodeChangeCursor, encodeChangeCursor } from '../domain/cursor-token';
import { ActionError, canonical, exact, fail, id, instant, object } from '../domain/values';
import { deferBeyondDueWarnings, evaluateItemPerspective, evaluateItemView, itemDeltaKey, itemType, itemUndoConflicts, planItemChanges, planItemUndo } from '../domain/item';
import { assertItemCollectionBudget, MAX_ITEM_CHANGES, MAX_ITEM_RECEIPT_BYTES, serializedItemBytes } from '../domain/item-budget';
import type { Item, ItemDelta, ItemFeedReceipt, ItemReceipt, ItemSnapshot } from '../data/types';
import type { ItemAccess, ItemHead, ItemStore } from './item-ports';

type Dependencies = Readonly<{
  store: ItemStore;
  access: ItemAccess;
  changeScope(epoch: string): Promise<string>;
  storeScope(): Promise<string>;
  now(): string;
}>;

export const itemWriteTools = ['apply_item_change', 'undo_item_change'] as const;
export const itemPreviewTool = 'preview_item_change';
const previewOperation = '00000000-0000-4000-8000-000000000000';
const changeKeys = ['change', 'changes'] as const;

function integer(input: unknown, min: number, max: number) {
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < min || input > max)
    fail('invalid_input', 'Integer outside the supported range.');
  return input;
}

function matchesReplay(prior: { payload: string; receipt: ItemReceipt }, payload: string) {
  if (prior.payload !== payload) fail('operation_id_reused', 'This operation ID was used with a different request.', 409);
  return prior.receipt;
}

function conflict(): never {
  return fail('revision_conflict', 'State changed. Read the latest revision before making a new write.', 409);
}

function operations(args: Record<string, unknown>) {
  const single = Object.hasOwn(args, 'change');
  if (single === Object.hasOwn(args, 'changes')) fail('invalid_input', 'Provide change or changes.');
  const inputs = single ? [args.change] : args.changes;
  if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > MAX_ITEM_CHANGES)
    fail('invalid_input', 'The batch must contain between 1 and ' + MAX_ITEM_CHANGES + ' changes.');
  return inputs.map(object);
}

function comments(inputs: readonly Record<string, unknown>[], target: ItemReceipt | undefined) {
  const items = new Set<string>();
  for (const input of inputs) if (input.kind === 'post_comment') items.add(id(input.item_id));
  for (const row of target?.changes ?? []) {
    if (row.table === 'items' && !row.before && row.after) items.add(row.after.id);
    if (row.table === 'comments') items.add((row.after ?? row.before)!.item_id);
  }
  return [...items];
}

function checkReceiptBudget(snapshot: ItemSnapshot, receipt: ItemReceipt, payload: string) {
  assertItemCollectionBudget(snapshot, receipt.changes);
  const receiptBytes = serializedItemBytes(receipt);
  if (receipt.changes.length > MAX_ITEM_CHANGES || receiptBytes > MAX_ITEM_RECEIPT_BYTES
      || receiptBytes + new TextEncoder().encode(payload).length > 1_900_000)
    fail('change_too_large', 'The operation exceeds the atomic write budget.', 413);
}

export function createItemService({ store, access, now, changeScope, storeScope }: Dependencies) {
  function writeRevision(args: Record<string, unknown>) {
    if (!access.canWrite) fail('insufficient_scope', 'Write permission is required.', 403);
    if (args.schemaVersion !== 2) fail('invalid_input', 'schemaVersion must be 2.');
    return integer(args.expected_revision, 0, Number.MAX_SAFE_INTEGER - 1);
  }

  function contextAt(head: ItemHead, revision: number) {
    if (head.write_fenced) fail('cutover_blocked', 'This database has not passed cutover reconciliation.', 503);
    if (head.revision !== revision) return conflict();
    return { revision: revision + 1, now: now(), actor: access.actor };
  }

  function checkedReceipt(operation: string, undoOf: string | null, context: ReturnType<typeof contextAt>,
    snapshot: ItemSnapshot, changes: readonly ItemDelta[], payload: string): ItemReceipt {
    const receipt = {
      operation_id: operation, revision: context.revision, actor: context.actor, committed_at: context.now, undo_of: undoOf, changes,
    };
    checkReceiptBudget(snapshot, receipt, payload);
    return receipt;
  }

  async function preview(args: Record<string, unknown>) {
    const revision = writeRevision(args);
    exact(args, ['schemaVersion', 'expected_revision', ...changeKeys]);
    const inputs = operations(args);
    const { head, snapshot } = await store.snapshot(comments(inputs, undefined));
    const context = contextAt(head, revision);
    const payload = canonical({ name: 'apply_item_change', arguments: { ...args, operation_id: previewOperation } });
    const { changes } = checkedReceipt(previewOperation, null, context, snapshot, planItemChanges(snapshot, inputs, context), payload);
    const warnings = deferBeyondDueWarnings(changes.filter(delta => delta.table === 'items' && delta.after !== null).map(delta => delta.after as Item));
    return { revision, evaluated_at: context.now, changes, warnings };
  }

  async function write(name: string, args: Record<string, unknown>) {
    const revision = writeRevision(args);
    const undo = name === 'undo_item_change';
    exact(args, ['schemaVersion', 'operation_id', 'expected_revision', ...(undo ? ['undo_of'] : changeKeys)]);
    const operation = id(args.operation_id);
    const payload = canonical({ name, arguments: args });
    const prior = await store.receipt(operation);
    if (prior !== null) return matchesReplay(prior, payload);
    if (await store.hasImportedOperation(operation))
      fail('legacy_operation_id', 'This operation ID was used before migration.', 409);
    const undoOf = undo ? id(args.undo_of) : null;
    const target = undoOf === null ? null : await store.receipt(undoOf);
    if (undo && (!target || target.receipt.undo_of !== null || JSON.parse(target.payload).name === 'undo_item_change'))
      fail('not_undoable', 'This operation cannot be undone.', 409);
    const inputs = undo ? [] : operations(args);
    const { head, snapshot, targetVersions, alreadyUndone } = await store.snapshot(comments(inputs, target?.receipt), target?.receipt);
    const replay = await store.receipt(operation);
    if (replay !== null) return matchesReplay(replay, payload);
    const context = contextAt(head, revision);
    const changes = target ? planUndo(target.receipt) : planItemChanges(snapshot, inputs, context);
    const receipt = checkedReceipt(operation, undoOf, context, snapshot, changes, payload);
    try {
      await store.commit({ expected: head, stored: { payload, receipt } });
    } catch {
      let won;
      let current;
      try {
        won = await store.receipt(operation);
        current = won === null ? await store.head() : head;
      } catch (error) {
        if (error instanceof ActionError && error.code === 'forbidden') throw error;
        return fail('outcome_unknown', 'Retain the exact request for receipt lookup and replay.', 503);
      }
      if (won !== null) {
        const result = matchesReplay(won, payload);
        return result;
      }
      if (current.write_fenced) fail('cutover_blocked', 'This database has not passed cutover reconciliation.', 503);
      if (current.revision !== revision || current.epoch !== head.epoch || current.fence_generation !== head.fence_generation)
        return conflict();
      return fail('outcome_unknown', 'Retain the exact request for receipt lookup and replay.', 503);
    }
    return receipt;

    function planUndo(receipt: ItemReceipt) {
      if (alreadyUndone) fail('not_undoable', 'This operation cannot be undone.', 409);
      const latest = new Set(targetVersions);
      if (receipt.changes.some(delta => !latest.has(delta.table + ':' + itemDeltaKey(delta))))
        fail('undo_conflict', 'A later operation changed this record.', 409);
      try {
        return planItemUndo(snapshot, receipt.changes, context);
      } catch (error) {
        if (error instanceof ActionError) fail('undo_conflict', 'Undo would invalidate a later change.', 409);
        throw error;
      }
    }
  }

  async function list(args: Record<string, unknown>) {
    exact(args, ['after_id', 'limit', 'inbox', 'snapshot_cursor']);
    const after = args.after_id === undefined ? '' : id(args.after_id);
    const limit = args.limit === undefined ? 25 : integer(args.limit, 1, 50);
    const inbox = args.inbox ?? false;
    if (typeof inbox !== 'boolean') fail('invalid_input', 'inbox must be a boolean.');
    const { head, items } = await store.page(after, limit + 1, inbox);
    const scope = await changeScope(head.epoch);
    const cursor = encodeChangeCursor(scope, head.revision);
    if (args.snapshot_cursor !== undefined && args.snapshot_cursor !== cursor) return conflict();
    if (after && args.snapshot_cursor === undefined) fail('invalid_input', 'Page continuation requires snapshot_cursor.');
    return {
      items: items.slice(0, limit), store_scope: await storeScope(), revision: head.revision, change_cursor: cursor,
      can_write: access.canWrite && !head.write_fenced,
      next_id: items.length > limit ? items[limit - 1].id : null,
    };
  }

  /** Decides, against the current state, whether each receipt's Undo would lose a later change. */
  async function undoConflictsFor(page: readonly ItemReceipt[]): Promise<ItemFeedReceipt[]> {
    if (!page.length) return [];
    const commentItems = [...new Set(page.flatMap(row => row.changes.flatMap(delta =>
      delta.table === 'comments' ? [(delta.after ?? delta.before)!.item_id] : [])))];
    const { snapshot } = await store.snapshot(commentItems);
    return page.map(row => ({ ...row, undo_conflict: itemUndoConflicts(snapshot, row.changes) }));
  }

  async function changes(args: Record<string, unknown>) {
    exact(args, ['cursor', 'limit']);
    const cursor = decodeChangeCursor(args.cursor);
    const limit = args.limit === undefined ? 10 : integer(args.limit, 1, 20);
    const cutoff = new Date(Date.parse(now()) - 30 * 24 * 60 * 60 * 1000).toISOString();
    const state = await store.history(cursor.position, cursor.through_revision, limit + 1, cutoff);
    const scope = await changeScope(state.head.epoch);
    const through = cursor.through_revision ?? state.head.revision;
    if (scope !== cursor.scope || through > state.head.revision || cursor.position > through
        || (cursor.position < through && (state.oldest === null || cursor.position < state.oldest - 1))) {
      fail('cursor_reset_required', 'Read a new snapshot and continue from its cursor.', 409);
    }
    let position = cursor.position;
    const page: ItemReceipt[] = [];
    let bytes = 0;
    for (const row of state.changes.slice(0, limit)) {
      if (row.revision !== position + 1) fail('cursor_reset_required', 'Change history is incomplete. Read a new snapshot.', 409);
      const size = new TextEncoder().encode(JSON.stringify(row)).length;
      if (page.length && bytes + size > 1_000_000) break;
      bytes += size;
      page.push(row);
      position = row.revision;
    }
    if (position < through && !page.length) fail('cursor_reset_required', 'Change history is incomplete. Read a new snapshot.', 409);
    const hasMore = position < through;
    const feed = await undoConflictsFor(page);
    return { changes: feed, has_more: hasMore, through_revision: through, next_cursor: encodeChangeCursor(scope, position, hasMore ? through : null) };
  }

  async function receipt(args: Record<string, unknown>) {
    exact(args, ['operation_id']);
    const key = id(args.operation_id);
    const recent = await store.receipt(key);
    return recent ? { status: 'committed', receipt: recent.receipt }
      : { status: await store.hasImportedOperation(key) ? 'imported' : 'unknown' };
  }

  return async (name: string, raw: unknown) => {
    const input = object(raw ?? {});
    const { store_scope: expectedStore, ...args } = input;
    if (Object.hasOwn(input, 'store_scope') && expectedStore !== await storeScope())
      fail('store_changed', 'The Item view belongs to a different store.', 409);
    switch (name) {
      case 'list_items': return list(args);
      case 'get_changes': return changes(args);
      case 'get_item_operation': return receipt(args);
      case itemPreviewTool: return preview(args);
      case 'list_item_comments': {
        exact(args, ['item_id', 'after_id', 'limit']);
        const limit = args.limit === undefined ? 25 : integer(args.limit, 1, 50);
        const comments = await store.comments(id(args.item_id), args.after_id === undefined ? '' : id(args.after_id), limit + 1);
        return { comments: comments.slice(0, limit), next_id: comments.length > limit ? comments[limit - 1].id : null };
      }
      case 'list_item_perspectives': {
        exact(args, []);
        return { perspectives: await store.perspectives() };
      }
      case 'list_item_tags': {
        exact(args, []);
        return store.tags();
      }
      case 'query_item_perspective': {
        exact(args, ['id', 'query', 'type', 'at']);
        const saved = Object.hasOwn(args, 'id');
        if (saved === Object.hasOwn(args, 'query') || (saved && Object.hasOwn(args, 'type')))
          fail('invalid_input', 'Provide either a saved perspective ID or a temporary query with optional type.');
        const at = args.at === undefined ? now() : instant(args.at);
        if (at === null) fail('invalid_input', 'An evaluation instant is required.');
        const { head, snapshot } = await store.snapshot();
        if (saved) {
          const key = id(args.id);
          const perspective = snapshot.perspectives.find(view => view.definition.id === key);
          if (!perspective) fail('not_found', 'Perspective does not exist.', 404);
          return {
            items: evaluateItemPerspective(snapshot, perspective, at), revision: head.revision, evaluated_at: at,
            perspective,
            ...(perspective.view ? { view: perspective.view } : {}),
          };
        }
        const type = args.type == null ? null : itemType(args.type);
        return { items: evaluateItemView(snapshot, args.query, type, at), revision: head.revision, evaluated_at: at };
      }
      case 'apply_item_change':
      case 'undo_item_change': return write(name, args);
      default: return fail('unknown_tool', 'Tool does not exist.', 404);
    }
  };
}
