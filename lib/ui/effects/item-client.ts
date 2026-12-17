import type {HostPort} from '../ports';
import type {UiResult, UiSnapshot} from '../model/types';
import {
  PREVIEW_ITEM_ID, changeArguments, operationStatusResult, planItemWrite, previewResult, receiptResult, recentChangePage, resolvedOnlyResult,
  toUiSnapshot, toWireSnapshot, type ItemChangesPage, type ItemOperationLookup, type ItemWireRead, type ItemWireChange,
} from '../model/item-wire';
import {createToolClient} from './tool-client';
import type {Item, ItemReceipt} from '../../data/types';
import {decodeChangeCursor, encodeChangeCursor} from '../../data/model/cursor-token';

const PAGE_LIMIT = 50;
const READ_ATTEMPTS = 3;
const HISTORY_PAGE = 20;

type Call = (name: string, args: Record<string, unknown>) => Promise<unknown>;

/** A deterministic version-4 shaped identifier, so a retained request replays onto the same record. */
export async function deriveCreatedId(operationId: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('created:' + operationId))).slice(0, 16);
  digest[6] = (digest[6] & 0x0f) | 0x40;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function failure(code: string, message: string): Error {
  return Object.assign(new Error(message), {code});
}

/**
 * Connects the widget's tool names to the Item tools. Writes and reads stay on the Item store;
 * the widget's record view is rebuilt from a fresh snapshot after each confirmed change.
 */
export function createItemToolClient(host: HostPort, ready: Promise<unknown>, presentError?: (code: unknown) => string) {
  const item: Call = createToolClient(host, ready, presentError) as Call;
  /** Exact change arguments of each write this client has sent, keyed by operation ID. */
  const plannedWrites = new Map<string, Record<string, unknown>>();

  /** The head and change cursor of the latest Item read, so a history read need not request the head again. */
  let lastHead: {revision: number; change_cursor: string} | null = null;

  async function readItems(): Promise<{revision: number; items: Item[]; cursor: string | null}> {
    const items: Item[] = [];
    let revision = -1;
    let cursor: string | null = null;
    let afterId: string | null = null;
    do {
      const page = await item('list_items', afterId === null
        ? {limit: PAGE_LIMIT}
        : {limit: PAGE_LIMIT, after_id: afterId, snapshot_cursor: cursor}) as {items: Item[]; revision: number; change_cursor: string; next_id: string | null};
      if (revision === -1) { revision = page.revision; cursor = page.change_cursor; }
      items.push(...page.items);
      afterId = page.next_id;
    } while (afterId !== null);
    lastHead = cursor === null ? null : {revision, change_cursor: cursor};
    return {revision, items, cursor};
  }

  /** One consistent read: the Items, Tags and Views must share a revision, or the read is retried. */
  async function readWire(): Promise<ItemWireRead> {
    for (let attempt = 1; ; attempt++) {
      const first = await readItems();
      const catalog = await item('list_item_tags', {}) as {tags: ItemWireRead['tags']; assignments: ItemWireRead['assignments']; revision: number};
      const views = await item('list_item_perspectives', {}) as {perspectives: ItemWireRead['perspectives']};
      if (first.revision === catalog.revision) {
        return {revision: first.revision, items: first.items, tags: catalog.tags, assignments: catalog.assignments, perspectives: views.perspectives};
      }
      if (attempt >= READ_ATTEMPTS) throw failure('unavailable', 'The current state changed while reading. Try again shortly.');
    }
  }

  /** Cached per head revision: the retained receipts oldest first, read through the forward-only change cursor. */
  let history: {head: number; receipts: ItemReceipt[]} | null = null;

  async function readHistory(): Promise<{head: number; receipts: ItemReceipt[]}> {
    const head = lastHead ?? await item('list_items', {limit: 1}) as {revision: number; change_cursor: string};
    if (history?.head === head.revision) return history;
    const scope = decodeChangeCursor(head.change_cursor).scope;
    const through = head.revision;
    // A start position is valid when it is not older than the retained window; validity only grows with position.
    const readsFrom = async (position: number): Promise<boolean> => {
      try {
        await item('get_changes', {cursor: encodeChangeCursor(scope, position, through), limit: 1});
        return true;
      } catch (error) {
        if ((error as {code?: string}).code === 'cursor_reset_required') return false;
        throw error;
      }
    };
    let low = 0;
    let high = through;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (await readsFrom(middle)) high = middle; else low = middle + 1;
    }
    const receipts: ItemReceipt[] = [];
    let cursor = encodeChangeCursor(scope, low, through);
    for (;;) {
      const page = await item('get_changes', {cursor, limit: HISTORY_PAGE}) as ItemChangesPage;
      receipts.push(...page.changes);
      if (!page.has_more) break;
      cursor = page.next_cursor;
    }
    history = {head: through, receipts};
    return history;
  }

  async function snapshot(now: () => string, result: UiResult | null = null): Promise<UiSnapshot> {
    const wire = await readWire();
    return toUiSnapshot(toWireSnapshot(wire), now(), result);
  }

  return async function call(name: string, args: unknown): Promise<unknown> {
    const input = (args ?? {}) as Record<string, unknown>;
    const now = () => new Date().toISOString();
    switch (name) {
      case 'list_actions': return snapshot(now);
      case 'preview_change': {
        const kind = String(input.kind);
        const payload = input.payload as Record<string, unknown>;
        const plan = planItemWrite(kind, payload, toWireSnapshot(await readWire()), PREVIEW_ITEM_ID);
        if (plan.changes.length) await item('preview_item_change', {schemaVersion: 2, expected_revision: input.expectedRevision, ...changeArguments(plan.changes)});
        return previewResult(input.expectedRevision as number, kind, payload);
      }
      case 'apply_change':
      case 'add_action':
      case 'undo_change': return write(name, input, now);
      case 'operation_status': {
        const lookup = await item('get_item_operation', {operation_id: input.operationId}) as ItemOperationLookup;
        return operationStatusResult(lookup);
      }
      case 'list_recent_changes': {
        const before = input.before_revision === undefined ? null : input.before_revision as number;
        const limit = input.limit as number;
        const read = await readHistory();
        return recentChangePage(read.receipts, read.head, before, limit);
      }
      case 'get_collaboration':
        throw failure('unavailable', 'Collaboration records are not part of the Item store.');
      default: throw failure('invalid_input', 'This operation is not supported.');
    }
  };

  async function write(name: string, input: Record<string, unknown>, now: () => string): Promise<UiSnapshot> {
    if (name === 'undo_change') {
      const receipt = await item('undo_item_change', {
        schemaVersion: 2, operation_id: input.operationId, expected_revision: input.expectedRevision, undo_of: input.undoOf,
      }) as ItemReceipt;
      return snapshot(now, receiptResult(receipt));
    }
    const operationId = String(name === 'add_action' ? input.request_id : input.operationId);
    const expected = name === 'add_action' ? input.expected_revision : input.expectedRevision;
    const kind = name === 'add_action' ? 'add' : String(input.kind);
    const payload = name === 'add_action' ? {title: input.title} : input.payload as Record<string, unknown>;
    // A retried operation replays the exact changes it first sent: re-planning against newer state would change the input.
    const retained = plannedWrites.get(operationId);
    if (retained) {
      const receipt = await item('apply_item_change', {schemaVersion: 2, operation_id: operationId, expected_revision: expected, ...retained}) as ItemReceipt;
      return snapshot(now, receiptResult(receipt));
    }
    const wire = toWireSnapshot(await readWire());
    const plan = planItemWrite(kind, payload, wire, await deriveCreatedId(operationId));
    if (!plan.changes.length) return snapshot(now, resolvedOnlyResult(operationId, plan));
    const changeArgs = changeArguments(plan.changes as ItemWireChange[]);
    plannedWrites.set(operationId, changeArgs);
    const receipt = await item('apply_item_change', {
      schemaVersion: 2, operation_id: operationId, expected_revision: expected, ...changeArgs,
    }) as ItemReceipt;
    return snapshot(now, receiptResult(receipt));
  }
}

