import type {HostPort} from '../ports';
import type {UiPreview, UiResult, UiSnapshot} from '../model/types';
import {PREVIEW_ITEM_ID, changeArguments, planItemWrite} from '../model/item-changes';
import {validCommentPage} from '../model/comment';
import {applyReceiptToRead} from '../model/item-read';
import {changeFeedPage, operationStatusResult, previewResult, receiptResult, resolvedOnlyResult, type ChangeFeedPage, type ItemChangesPage, type ItemFeedReceipt, type ItemOperationLookup, type ItemReceipt} from '../model/item-receipts';
import {projectItemSnapshot, type Item, type ItemPerspective, type ItemRead, type ItemTagAssignment, type Tag} from '../model/item-projection';
import {createToolClient} from './tool-client';
import {decodeChangeCursor, encodeChangeCursor} from '../../domain/cursor-token';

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
 * Connects the widget's commands to the Item tools. This is an effect adapter only: it reads and writes
 * Items as the Item store returns them, and the widget's rows are derived by the pure projection.
 */
/** The clock is an effect injected at this entry point; it stamps reads and decides which Items count as deferred now. */
export function createItemToolClient(host: HostPort, ready: Promise<unknown>, presentError?: (code: unknown) => string, clock: () => string = () => new Date().toISOString()) {
  const item: Call = createToolClient(host, ready, presentError) as Call;
  /** Exact change arguments of each write this client has sent, keyed by operation ID. */
  // The request each operation ID was first planned from, with its exact changes, for identical replay.
  const plannedWrites = new Map<string, {request: string; changes: Record<string, unknown>}>();

  /** Undo operation IDs already sent: a resend is a replay whose receipt may be older than the current state. */
  const sentUndos = new Set<string>();

  /** The head and change cursor of the latest Item read, so a history read need not request the head again. */
  let lastHead: {revision: number; change_cursor: string} | null = null;

  /**
   * The state at one revision: the latest full read, advanced by this client's own committed receipts.
   * A plan reuses it only while it is exactly the revision the caller writes against; otherwise the state is read again.
   */
  let held: ItemRead | null = null;

  async function current(expected: unknown): Promise<ItemRead> {
    return held !== null && held.revision === expected ? held : (held = await readWire());
  }

  /** The snapshot after a committed receipt: the held state advanced by it when it is the next revision, else one full read. */
  async function afterReceipt(receipt: ItemReceipt, now: () => string): Promise<UiSnapshot> {
    const next = held === null ? null : applyReceiptToRead(held, receipt);
    if (next !== null && lastHead !== null) {
      // The change feed's head moves with the receipt; the scope is unchanged within one store epoch.
      held = next;
      lastHead = {revision: next.revision, change_cursor: encodeChangeCursor(decodeChangeCursor(lastHead.change_cursor).scope, next.revision)};
    } else held = await readWire();
    return projectItemSnapshot(held, now(), receiptResult(receipt));
  }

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

  /** One consistent read: Items, Tags, assignments and Views must share a revision, or the read is retried. */
  async function readWire(): Promise<ItemRead> {
    for (let attempt = 1; ; attempt++) {
      const first = await readItems();
      const catalog = await item('list_item_tags', {}) as {tags: Tag[]; assignments: ItemTagAssignment[]; revision: number};
      const views = await item('list_item_perspectives', {}) as {perspectives: ItemPerspective[]};
      if (first.revision === catalog.revision) {
        return {revision: first.revision, items: first.items, tags: catalog.tags, assignments: catalog.assignments, perspectives: views.perspectives};
      }
      if (attempt >= READ_ATTEMPTS) throw failure('unavailable', 'The current state changed while reading. Try again shortly.');
    }
  }

  /** Cached per head revision and epoch scope: the retained receipts oldest first, read through the forward-only change cursor. */
  let history: {head: number; scope: string; receipts: ItemFeedReceipt[]} | null = null;
  /** The retained start last reported for this store scope; refreshed on first use or cursor reset. */
  let retainedStart: {scope: string; oldest: number} | null = null;

  async function readHistory(): Promise<{head: number; receipts: ItemFeedReceipt[]}> {
    for (let attempt = 0; ; attempt++) {
      const head = attempt === 0
        ? lastHead ?? await item('list_items', {limit: 1}) as {revision: number; change_cursor: string}
        : await item('list_items', {limit: 1}) as {revision: number; change_cursor: string};
      const scope = decodeChangeCursor(head.change_cursor).scope;
      if (history?.head === head.revision && history.scope === scope) return history;
      const through = head.revision;
      try {
        let known = retainedStart?.scope === scope ? retainedStart : null;
        if (known === null) {
          // The server reports the retained start on a head-position read, so no cursor probe can be older than the window.
          const probe = await item('get_changes', {cursor: head.change_cursor, limit: 1}) as ItemChangesPage;
          if (typeof probe.oldest_revision !== 'number') {
            history = {head: through, scope, receipts: []};
            return history;
          }
          known = retainedStart = {scope, oldest: probe.oldest_revision};
        }
        const receipts: ItemFeedReceipt[] = [];
        let cursor = encodeChangeCursor(scope, known.oldest - 1, through);
        for (;;) {
          const page = await item('get_changes', {cursor, limit: HISTORY_PAGE}) as ItemChangesPage;
          receipts.push(...page.changes);
          retainedStart = typeof page.oldest_revision === 'number' ? {scope, oldest: page.oldest_revision} : null;
          if (!page.has_more) break;
          cursor = page.next_cursor;
        }
        history = {head: through, scope, receipts};
        return history;
      } catch (error) {
        if ((error as {code?: string}).code !== 'cursor_reset_required' || attempt >= 1) throw error;
        // The retained window or store epoch moved; reread the head and its start once.
        retainedStart = null;
        history = null;
      }
    }
  }

  async function snapshot(now: () => string, result: UiResult | null = null): Promise<UiSnapshot> {
    const current = held;
    if (current !== null && lastHead !== null && lastHead.revision === current.revision) {
      // A refresh reads the head first: an unchanged revision and epoch-scoped cursor mean the held read is still current.
      const head = await item('list_items', {limit: 1}) as {revision: number; change_cursor: string};
      if (head.revision === current.revision && head.change_cursor === lastHead.change_cursor)
        return projectItemSnapshot(current, now(), result ?? undefined);
    }
    held = await readWire();
    return projectItemSnapshot(held, now(), result ?? undefined);
  }

  return async function call(name: string, args: unknown): Promise<unknown> {
    const input = (args ?? {}) as Record<string, unknown>;
    const now = clock;
    switch (name) {
      case 'read_items': return snapshot(now);
      case 'preview_change': {
        const kind = String(input.kind);
        const payload = input.payload as Record<string, unknown>;
        const plan = planItemWrite(kind, payload, projectItemSnapshot(await current(input.expectedRevision), now()), PREVIEW_ITEM_ID);
        const warnings = plan.changes.length
          ? (await item('preview_item_change', {schemaVersion: 2, expected_revision: input.expectedRevision, ...changeArguments(plan.changes)}) as {warnings: {id: string; due_at: string}[]}).warnings
          : [];
        return previewResult(input.expectedRevision as number, kind, payload, warnings) satisfies UiPreview;
      }
      case 'apply_change':
      case 'undo_change': return write(name, input, now);
      case 'operation_status': {
        const lookup = await item('get_item_operation', {operation_id: input.operationId}) as ItemOperationLookup;
        return operationStatusResult(lookup);
      }
      case 'list_recent_changes': {
        const before = input.before_revision === undefined ? null : input.before_revision as number;
        const read = await readHistory();
        return changeFeedPage(read.receipts, read.head, before, input.limit as number) satisfies ChangeFeedPage;
      }
      case 'list_comments': {
        const itemId = input.itemId;
        const after = input.after;
        if (typeof itemId !== 'string' || itemId === '') throw failure('invalid_input', 'An Item is required to read its Comments.');
        if (after !== undefined && after !== null && typeof after !== 'string') throw failure('invalid_input', 'A comment cursor must be text.');
        const page = await item('list_item_comments', after ? {item_id: itemId, after_id: after} : {item_id: itemId});
        if (!validCommentPage(page)) throw failure('unavailable', 'The Comments could not be read.');
        return page;
      }
      default: throw failure('invalid_input', 'This operation is not supported.');
    }
  };

  async function write(name: string, input: Record<string, unknown>, now: () => string): Promise<UiSnapshot> {
    if (name === 'undo_change') {
      const undoId = String(input.operationId);
      const resent = sentUndos.has(undoId);
      sentUndos.add(undoId);
      const receipt = await item('undo_item_change', {
        schemaVersion: 2, operation_id: input.operationId, expected_revision: input.expectedRevision, undo_of: input.undoOf,
      }) as ItemReceipt;
      // A replayed receipt says nothing about the state now, so show the latest.
      return resent ? snapshot(now, receiptResult(receipt)) : afterReceipt(receipt, now);
    }
    const operationId = String(input.operationId);
    const expected = input.expectedRevision;
    // A retried operation replays the exact changes it first sent: re-planning against newer state would change the input.
    const kind = String(input.kind);
    const payload = input.payload as Record<string, unknown>;
    const request = JSON.stringify({kind, payload});
    const retained = plannedWrites.get(operationId);
    if (retained) {
      // Different input under a used operation ID is rejected, as the service would; it is never replayed silently.
      if (retained.request !== request) throw failure('operation_id_reused', 'This operation ID was used with a different request.');
      const receipt = await item('apply_item_change', {schemaVersion: 2, operation_id: operationId, expected_revision: expected, ...retained.changes}) as ItemReceipt;
      return snapshot(now, receiptResult(receipt));
    }
    const plan = planItemWrite(kind, payload, projectItemSnapshot(await current(expected), now()), await deriveCreatedId(operationId));
    if (!plan.changes.length) return snapshot(now, resolvedOnlyResult(operationId, plan.resolved));
    const changeArgs = changeArguments(plan.changes);
    plannedWrites.set(operationId, {request, changes: changeArgs});
    const receipt = await item('apply_item_change', {
      schemaVersion: 2, operation_id: operationId, expected_revision: expected, ...changeArgs,
    }) as ItemReceipt;
    return afterReceipt(receipt, now);
  }
}
