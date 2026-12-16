import { decodeChangeCursor, encodeChangeCursor } from '../data/model/cursor-token';
import { itemDeltaKey } from '../data/model/item-history';
import { ActionError, canonical, exact, fail, id, instant, object } from '../domain/values';
import { evaluateItemPerspective, planItemChange, planItemUndo } from '../domain/item';
import { assertItemCollectionBudget, MAX_ITEM_CHANGES, MAX_ITEM_RECEIPT_BYTES, serializedItemBytes } from '../domain/item-budget';
import type { ItemReceipt } from '../data/types';
import type { ItemAdmission, UserItemStore } from './item-ports';

type Dependencies = Readonly<{
  store: UserItemStore;
  admission: ItemAdmission;
  changeScope(epoch: string): Promise<string>;
  accountScope(): Promise<string>;
  now(): string;
  writeEnabled: boolean;
}>;

export const itemWriteTools = ['apply_item_change', 'undo_item_change'] as const;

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

export function createItemService({ store, admission, now, writeEnabled, changeScope, accountScope }: Dependencies) {
  async function write(name: string, args: Record<string, unknown>) {
    if (!admission.canWrite) fail('insufficient_scope', 'Write permission is required.', 403);
    if (!writeEnabled) fail('write_blocked', 'Writes are disabled.', 503);
    const undo = name === 'undo_item_change';
    exact(args, ['schemaVersion', 'operation_id', 'expected_revision', undo ? 'undo_of' : 'change']);
    if (args.schemaVersion !== 2) fail('invalid_input', 'schemaVersion must be 2.');
    const operation = id(args.operation_id);
    const revision = integer(args.expected_revision, 0, Number.MAX_SAFE_INTEGER - 1);
    const payload = canonical({ name, arguments: args });
    const prior = await store.receipt(operation);
    if (prior !== null) return matchesReplay(prior, payload);
    if (await store.importedOperation(operation))
      fail('legacy_operation_id', 'Check the preserved legacy receipt before retrying.', 409);
    const undoOf = undo ? id(args.undo_of) : null;
    const target = undoOf === null ? null : await store.receipt(undoOf);
    const legacy = undoOf !== null && target === null ? await store.importedOperation(undoOf) : null;
    if (undo && (target ? target.receipt.undo_of !== null || target.receipt.legacy_undo_of !== undefined : !legacy?.plan))
      fail('not_undoable', legacy ? 'Legacy Undo disposition: ' + legacy.disposition : 'This operation cannot be undone.', 409);
    const body = undo ? null : object(args.change);
    const createdItem = target?.receipt.changes.find(delta => delta.table === 'items' && delta.before === null);
    const createdItemId = createdItem?.table === 'items' ? createdItem.after?.id : undefined;
    const postItem = body?.kind === 'post_thread' ? id(body.item_id)
      : target?.receipt.changes.find(delta => delta.table === 'posts')?.after?.item_id ?? createdItemId;
    const { head, snapshot, targetVersions, alreadyUndone } = await store.snapshot(postItem, target?.receipt, legacy ? undoOf! : undefined);
    const replay = await store.receipt(operation);
    if (replay !== null) return matchesReplay(replay, payload);
    if (head.write_fenced) fail('cutover_blocked', 'This database has not passed cutover reconciliation.', 503);
    if (head.revision !== revision) return conflict();
    const timestamp = now();
    const context = { revision: revision + 1, now: timestamp, actor: admission.actor };
    const changes = undo ? planUndo() : planItemChange(snapshot, body, context);
    assertItemCollectionBudget(snapshot, changes);
    for (const change of changes) {
      if (change.table !== 'items' || !change.before) continue;
      if ((!change.after || change.before.type !== change.after.type)
          && await store.hasImportedItemRestriction(change.before.id, change.after !== null))
        fail('legacy_collaboration_conflict', 'A linked legacy collaboration requires resolution before this change.', 409);
    }
    const receipt = {
      operation_id: operation, revision: context.revision, actor: admission.actor, committed_at: timestamp, undo_of: legacy ? null : undoOf, ...(legacy ? { legacy_undo_of: undoOf! } : {}), changes,
    };
    const encoder = new TextEncoder();
    const receiptBytes = serializedItemBytes(receipt);
    if (changes.length > MAX_ITEM_CHANGES || receiptBytes > MAX_ITEM_RECEIPT_BYTES || receiptBytes + encoder.encode(payload).length > 1_900_000)
      fail('change_too_large', 'The operation exceeds the atomic write budget.', 413);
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
      if (current.revision !== revision || current.epoch !== head.epoch) return conflict();
      return fail('outcome_unknown', 'Retain the exact request for receipt lookup and replay.', 503);
    }
    return receipt;

    function planUndo() {
      if (alreadyUndone) fail('not_undoable', 'This operation cannot be undone.', 409);
      if (target) {
        const latest = new Set(targetVersions);
        if (target.receipt.changes.some(delta => !latest.has(delta.table + ':' + itemDeltaKey(delta))))
          fail('undo_conflict', 'A later operation changed this record.', 409);
      }
      const plan = legacy?.plan;
      if (plan?.references.some(reference => canonical(snapshot.items.find(row => row.id === reference.id) ?? null) !== canonical(reference)))
        fail('undo_conflict', 'A referenced Item changed after migration.', 409);
      try {
        return planItemUndo(snapshot, target?.receipt.changes ?? plan!.changes, context);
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
      items: items.slice(0, limit), account_scope: await accountScope(), revision: head.revision, change_cursor: cursor,
      can_write: admission.canWrite && writeEnabled && !head.write_fenced,
      next_id: items.length > limit ? items[limit - 1].id : null,
    };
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
    return { changes: page, has_more: hasMore, through_revision: through, next_cursor: encodeChangeCursor(scope, position, hasMore ? through : null) };
  }

  async function receipt(args: Record<string, unknown>) {
    exact(args, ['operation_id']);
    const key = id(args.operation_id);
    const recent = await store.receipt(key);
    return recent ? { status: 'committed', receipt: recent.receipt }
      : { status: await store.importedOperation(key) ? 'imported' : 'unknown' };
  }

  return async (name: string, raw: unknown) => {
    const input = object(raw ?? {});
    const { account_scope: expectedAccount, ...args } = input;
    if (Object.hasOwn(input, 'account_scope') && expectedAccount !== await accountScope())
      fail('account_changed', 'The Item view belongs to a different account.', 409);
    switch (name) {
      case 'list_items': return list(args);
      case 'get_changes': return changes(args);
      case 'get_item_operation': return receipt(args);
      case 'list_item_thread': {
        exact(args, ['item_id', 'after_id', 'limit']);
        const limit = args.limit === undefined ? 25 : integer(args.limit, 1, 50);
        const posts = await store.thread(id(args.item_id), args.after_id === undefined ? '' : id(args.after_id), limit + 1);
        return { posts: posts.slice(0, limit), next_id: posts.length > limit ? posts[limit - 1].id : null };
      }
      case 'list_item_perspectives': {
        exact(args, []);
        return { perspectives: await store.perspectives() };
      }
      case 'query_item_perspective': {
        exact(args, ['id', 'at']);
        const key = id(args.id);
        const at = args.at === undefined ? now() : instant(args.at);
        if (at === null) fail('invalid_input', 'An evaluation instant is required.');
        const { head, snapshot } = await store.snapshot();
        const perspective = snapshot.perspectives.find(view => view.definition.id === key);
        if (!perspective) fail('not_found', 'Perspective does not exist.', 404);
        return { items: evaluateItemPerspective(snapshot, perspective, at), revision: head.revision, evaluated_at: at };
      }
      case 'apply_item_change':
      case 'undo_item_change': return write(name, args);
      default: return fail('unknown_tool', 'Tool does not exist.', 404);
    }
  };
}
