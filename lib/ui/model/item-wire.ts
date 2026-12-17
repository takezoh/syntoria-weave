import type {
  Action, ActionTag, EntityDelta, Item, ItemPerspective, ItemReceipt, ItemTagAssignment, Perspective, Project, RecentChangeItem,
  Snapshot, Tag, UndoAvailability,
} from '../../data/types';
import {actionMoveEdits, nodePath, project, projectMoveEdits, tagMoveEdits} from '../../domain/core';
import {listScopes} from '../../domain/operations';
import type {UiPreview, UiResult, UiSnapshot} from './types';

/** Pure mapping between the widget's view records and the Item wire contract. No effects, no clock. */
export type ItemWireChange = Readonly<Record<string, unknown>>;
export type ItemWirePlan = Readonly<{changes: readonly ItemWireChange[]; resolved?: UiResult['resolved']}>;
export type ItemWireRead = Readonly<{revision: number; items: readonly Item[]; tags: readonly Tag[]; assignments: readonly ItemTagAssignment[]; perspectives: readonly ItemPerspective[]}>;
export type ItemOperationLookup = Readonly<{status: 'committed'; receipt: ItemReceipt} | {status: 'imported' | 'unknown'}>;

/** Placeholder ID for previews, which reserve no identifiers. */
export const PREVIEW_ITEM_ID = '00000000-0000-4000-8000-000000000000';

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), {code});
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string') fail('invalid_input', `${field} must be text.`);
  return value;
}

function optionalText(payload: Record<string, unknown>, field: string, fallback: string): string {
  return Object.hasOwn(payload, field) ? text(payload[field], field) : fallback;
}

function nullableId(payload: Record<string, unknown>, field: string): string | null {
  const value = payload[field];
  return value === undefined || value === null ? null : text(value, field);
}

/** Builds the widget's record view from one consistent Item read. Projects keep their own rank. */
export function toWireSnapshot(read: ItemWireRead): Snapshot {
  const actions: Action[] = [];
  const projects: Project[] = [];
  for (const item of read.items) {
    if (item.type === 'action') {
      actions.push({
        id: item.id, title: item.title, revision: item.revision, parent_id: item.parent_id, project_id: item.project_id,
        status: item.status, due_at: item.due_at, defer_until: item.defer_until, notes: item.notes, metadata: item.metadata,
        order: item.order, flagged: item.flagged, created_at: item.created_at, updated_at: item.updated_at,
      });
    } else {
      projects.push({
        id: item.id, order: item.project_order, name: item.title, description: item.description, parent_id: item.parent_id,
        revision: item.revision, created_at: item.created_at, updated_at: item.updated_at,
      });
    }
  }
  const actionIds = new Set(actions.map(action => action.id));
  const actionTags: ActionTag[] = read.assignments
    .filter(row => actionIds.has(row.item_id))
    .map(row => ({action_id: row.item_id, tag_id: row.tag_id, revision: row.revision}));
  return {
    revision: read.revision,
    catalog_identity_ledger: [],
    actions,
    projects,
    tags: read.tags.map(tag => ({...tag})),
    action_tags: actionTags,
    perspectives: read.perspectives.map(row => row.definition as Perspective),
  };
}

/** The snapshot the widget renders: derived display fields come from the existing projections. */
export function toUiSnapshot(snapshot: Snapshot, now: string, result: UiResult | null): UiSnapshot {
  const actions = project(snapshot, now);
  return {
    revision: snapshot.revision,
    actions,
    list_scopes: listScopes(actions),
    projects: snapshot.projects.map(row => ({...row, path: nodePath(snapshot.projects, row.id)})),
    tags: snapshot.tags.map(row => ({...row, path: nodePath(snapshot.tags, row.id)})),
    action_tags: snapshot.action_tags,
    perspectives: snapshot.perspectives,
    result: result ?? undefined,
    retrieved_at: now,
  } as UiSnapshot;
}

function nextActionOrder(snapshot: Snapshot, parent: string | null, projectId: string | null, exclude?: string): number {
  const peers = snapshot.actions.filter(row => row.id !== exclude && row.parent_id === parent && (parent !== null || row.project_id === projectId));
  return peers.length ? peers.reduce((max, row) => Math.max(max, row.order), 0) + 1 : 0;
}

function nextCatalogOrder(rows: readonly {id: string; parent_id: string | null; order: number}[], parent: string | null): number {
  const peers = rows.filter(row => row.parent_id === parent);
  return peers.length ? peers.reduce((max, row) => Math.max(max, row.order), 0) + 1 : 0;
}

function createAction(snapshot: Snapshot, payload: Record<string, unknown>, id: string): ItemWireChange[] {
  const title = text(payload.title, 'title');
  const parent = nullableId(payload, 'parent_id');
  const project = nullableId(payload, 'project_id');
  const tags = Array.isArray(payload.tag_ids) ? payload.tag_ids.map(value => text(value, 'tag_id')) : [];
  const order = Object.hasOwn(payload, 'order') ? payload.order : nextActionOrder(snapshot, parent, project);
  return [
    {
      kind: 'put_item', id, type: 'action', title, notes: optionalText(payload, 'notes', ''), flagged: payload.flagged === true,
      parent_id: parent, project_id: project, order,
    },
    ...tags.map(tag => ({kind: 'set_item_tag', item_id: id, tag_id: tag, assigned: true})),
  ];
}

/**
 * Plans the Item changes for one widget write. `createdId` is used only when the write creates a record.
 * Returns no changes when the write only resolves an existing catalog record.
 */
export function planItemWrite(kind: string, payload: Record<string, unknown>, snapshot: Snapshot, createdId: string): ItemWirePlan {
  switch (kind) {
    case 'add': return {changes: createAction(snapshot, payload, createdId), resolved: {actions: [{id: createdId}]}};
    case 'edit': {
      const id = text(payload.id, 'id');
      const current = snapshot.actions.find(row => row.id === id);
      if (!current) fail('not_found', 'The action is no longer available.');
      const change: Record<string, unknown> = {kind: 'put_item', id};
      for (const field of ['title', 'notes', 'flagged', 'due_at'] as const) if (Object.hasOwn(payload, field)) change[field] = payload[field];
      if (Object.hasOwn(payload, 'order')) change.order = payload.order;
      if (Object.hasOwn(payload, 'parent_id')) {
        change.parent_id = payload.parent_id;
        if (!Object.hasOwn(payload, 'order') && payload.parent_id !== current.parent_id)
          change.order = nextActionOrder(snapshot, nullableId(payload, 'parent_id'), current.project_id, current.id);
      }
      return {changes: [change]};
    }
    case 'status': return {changes: [{kind: 'put_item', id: text(payload.id, 'id'), status: payload.status}]};
    case 'complete': return {changes: [{kind: 'put_item', id: text(payload.id, 'id'), status: 'completed'}]};
    case 'cancel': return {changes: [{kind: 'put_item', id: text(payload.id, 'id'), status: 'dropped'}]};
    case 'reopen': {
      const ancestors = Array.isArray(payload.reopen_ancestors) ? payload.reopen_ancestors.map(value => text(value, 'reopen_ancestors')) : [];
      return {changes: [payload.id, ...ancestors].map(id => ({kind: 'put_item', id: text(id, 'id'), status: 'active'}))};
    }
    case 'defer': {
      const id = text(payload.id, 'id');
      return {changes: [payload.until !== undefined
        ? {kind: 'put_item', id, defer_until: payload.until}
        : {kind: 'put_item', id, defer_date: payload.date, timezone: payload.timezone}]};
    }
    case 'release': return {changes: [{kind: 'put_item', id: text(payload.id, 'id'), defer_until: null}]};
    case 'action_project': return {changes: [{kind: 'put_item', id: text(payload.id, 'id'), project_id: nullableId(payload, 'project_id')}]};
    case 'action_tag': return {changes: [{kind: 'set_item_tag', item_id: text(payload.id, 'id'), tag_id: text(payload.tag_id, 'tag_id'), assigned: payload.enabled === true}]};
    case 'action_move': return {changes: actionMoveEdits(snapshot, payload).map(edit => ({kind: 'put_item', id: edit.id, parent_id: edit.parent_id, order: edit.order}))};
    case 'project_add': {
      const parent = nullableId(payload, 'parent_id');
      return {
        changes: [{
          kind: 'put_item', id: createdId, type: 'project', title: text(payload.name, 'name'),
          description: optionalText(payload, 'description', ''), parent_id: parent, project_order: nextCatalogOrder(snapshot.projects, parent),
        }],
        resolved: {project: {id: createdId, created: true}},
      };
    }
    case 'tag_add': {
      const parent = nullableId(payload, 'parent_id');
      return {
        changes: [{kind: 'put_tag', id: createdId, name: text(payload.name, 'name'), description: optionalText(payload, 'description', ''), parent_id: parent, order: nextCatalogOrder(snapshot.tags, parent)}],
        resolved: {tag: {id: createdId, created: true}},
      };
    }
    case 'project_get_or_create':
    case 'tag_get_or_create': {
      const type = kind === 'project_get_or_create' ? 'project' : 'tag';
      const name = text(payload.name, 'name');
      const parent = nullableId(payload, 'parent_id');
      const rows = type === 'project' ? snapshot.projects : snapshot.tags;
      const existing = rows.find(row => row.parent_id === parent && row.name === name);
      if (existing) return {changes: [], resolved: {[type]: {id: existing.id, created: false}}};
      return planItemWrite(type + '_add', {name, parent_id: parent, description: payload.description}, snapshot, createdId);
    }
    case 'project_edit':
    case 'tag_edit': {
      const id = text(payload.id, 'id');
      if (kind === 'project_edit') {
        const change: Record<string, unknown> = {kind: 'put_item', id};
        if (Object.hasOwn(payload, 'name')) change.title = payload.name;
        if (Object.hasOwn(payload, 'description')) change.description = payload.description;
        return {changes: [change]};
      }
      const change: Record<string, unknown> = {kind: 'put_tag', id};
      if (Object.hasOwn(payload, 'name')) change.name = payload.name;
      if (Object.hasOwn(payload, 'description')) change.description = payload.description;
      return {changes: [change]};
    }
    case 'project_move': return {changes: projectMoveEdits(snapshot, payload).map(edit => ({kind: 'put_item', id: edit.id, parent_id: edit.parent_id, project_order: edit.order}))};
    case 'tag_move': return {changes: tagMoveEdits(snapshot, payload).map(edit => ({kind: 'put_tag', id: edit.id, parent_id: edit.parent_id, order: edit.order}))};
    default: return fail('invalid_input', 'This change is not supported.');
  }
}

/** Converts a committed Item receipt into the widget's result: changed actions and resolved creations. */
export function receiptResult(receipt: ItemReceipt): UiResult {
  const changedIds: string[] = [];
  const actions: {id: string}[] = [];
  const resolved: {project?: {id: string; created: boolean}; tag?: {id: string; created: boolean}} = {};
  for (const row of receipt.changes) {
    if (row.table === 'items') {
      const item = (row.after ?? row.before)!;
      if (item.type === 'action') {
        changedIds.push(item.id);
        if (!row.before && row.after) actions.push({id: item.id});
      } else if (!row.before && row.after) resolved.project = {id: item.id, created: true};
    } else if (row.table === 'tags' && !row.before && row.after) resolved.tag = {id: row.after.id, created: true};
  }
  return {
    operationId: receipt.operation_id,
    changedIds,
    resolved: {...(actions.length ? {actions} : {}), ...resolved},
  };
}

/** Result for a write that needed no Item commit, such as resolving an existing catalog record. */
export function resolvedOnlyResult(operationId: string, plan: ItemWirePlan): UiResult {
  return {operationId, changedIds: [], resolved: plan.resolved};
}

export function previewResult(expectedRevision: number, kind: string, payload: Record<string, unknown>): UiPreview {
  return {expectedRevision, kind, payload};
}

/** Maps an Item operation lookup to the widget's check result. Imported and unknown IDs were not applied here. */
export function operationStatusResult(lookup: ItemOperationLookup): {status: 'applied' | 'not_observed'; result?: UiResult} {
  return lookup.status === 'committed'
    ? {status: 'applied', result: receiptResult(lookup.receipt)}
    : {status: 'not_observed'};
}

/** Wire input for a planned change list: one change uses `change`, several use an ordered `changes` batch. */
export function changeArguments(changes: readonly ItemWireChange[]): Record<string, unknown> {
  return changes.length === 1 ? {change: changes[0]} : {changes: [...changes]};
}


/** One Item-store change page as `get_changes` returns it, oldest first. */
export type ItemChangesPage = Readonly<{changes: readonly ItemReceipt[]; has_more: boolean; next_cursor: string}>;

function recordOf(item: Item): Snapshot {
  return toWireSnapshot({revision: 0, items: [item], tags: [], assignments: [], perspectives: []});
}

function deltaKey(delta: ItemReceipt['changes'][number]): string {
  const row = delta.after ?? delta.before;
  if (!row) return '';
  switch (delta.table) {
    case 'items': return `item:${(row as Item).id}`;
    case 'tags': return `tag:${(row as Tag).id}`;
    case 'assignments': return `assignment:${(row as ItemTagAssignment).item_id}:${(row as ItemTagAssignment).tag_id}`;
    case 'perspectives': return `perspective:${(row as ItemPerspective).definition.id}`;
    default: return '';
  }
}

/** Maps one Item delta to the feed's change record; thread posts have no feed line and are skipped. */
function feedChanges(receipt: ItemReceipt): RecentChangeItem['changes'] {
  const actionDeltas: Array<EntityDelta<Action>> = [];
  const projectDeltas: Array<EntityDelta<Project>> = [];
  const tagDeltas: Array<EntityDelta<Tag>> = [];
  const perspectiveDeltas: Array<EntityDelta<Perspective>> = [];
  const actionTagDeltas: Array<EntityDelta<ActionTag>> = [];
  for (const delta of receipt.changes) {
    if (delta.table === 'items') {
      const before = delta.before ? recordOf(delta.before) : null;
      const after = delta.after ? recordOf(delta.after) : null;
      if (delta.before?.type === 'action' || delta.after?.type === 'action') {
        actionDeltas.push({before: before?.actions[0] ?? null, after: after?.actions[0] ?? null});
      } else {
        projectDeltas.push({before: before?.projects[0] ?? null, after: after?.projects[0] ?? null});
      }
    } else if (delta.table === 'tags') {
      tagDeltas.push({before: delta.before ? {...delta.before} : null, after: delta.after ? {...delta.after} : null});
    } else if (delta.table === 'perspectives') {
      perspectiveDeltas.push({
        before: delta.before ? (delta.before.definition as Perspective) : null,
        after: delta.after ? (delta.after.definition as Perspective) : null,
      });
    } else if (delta.table === 'assignments') {
      const pick = (row: ItemTagAssignment | null): ActionTag | null => row ? {action_id: row.item_id, tag_id: row.tag_id, revision: row.revision} : null;
      actionTagDeltas.push({before: pick(delta.before), after: pick(delta.after)});
    }
  }
  return {actions: actionDeltas, projects: projectDeltas, tags: tagDeltas, perspectives: perspectiveDeltas, action_tags: actionTagDeltas};
}

/**
 * The newest-first change feed built from retained Item receipts. Undo availability is read from the
 * receipts themselves: a later receipt that undid it, or a later receipt touching the same record, decides.
 */
export function recentChangePage(
  receipts: readonly ItemReceipt[], head: number, before: number | null, limit: number,
): {head_revision: number; oldest_revision: number | null; next_before_revision: number | null; changes: RecentChangeItem[]} {
  const newestFirst = [...receipts].sort((a, b) => b.revision - a.revision);
  const undoneBy = new Map<string, string>();
  for (const receipt of receipts) if (receipt.undo_of) undoneBy.set(receipt.undo_of, receipt.operation_id);
  const laterKeys = new Set<string>();
  const statusOf = new Map<string, UndoAvailability>();
  for (const receipt of newestFirst) {
    const keys = receipt.changes.map(deltaKey).filter(Boolean);
    const status: UndoAvailability = undoneBy.has(receipt.operation_id) ? 'undone'
      : receipt.undo_of ? 'not_undoable'
      : keys.some(key => laterKeys.has(key)) ? 'conflict' : 'available';
    statusOf.set(receipt.operation_id, status);
    keys.forEach(key => laterKeys.add(key));
  }
  const eligible = newestFirst.filter(receipt => before === null || receipt.revision < before);
  const shown = eligible.slice(0, limit);
  return {
    head_revision: head,
    oldest_revision: receipts.length ? Math.min(...receipts.map(receipt => receipt.revision)) : null,
    next_before_revision: eligible.length > limit ? shown[shown.length - 1].revision : null,
    changes: shown.map(receipt => ({
      operation_id: receipt.operation_id,
      revision_before: receipt.revision - 1,
      revision_after: receipt.revision,
      committed_at: receipt.committed_at,
      undo_of: receipt.undo_of,
      undone_by: undoneBy.get(receipt.operation_id) ?? null,
      client_id: null,
      actor_kind: receipt.actor.kind === 'user' ? 'user' : 'client',
      summary: null,
      client_name: null,
      collaboration_id: null,
      changes: feedChanges(receipt),
      undo: {status: statusOf.get(receipt.operation_id) ?? 'not_undoable'},
    })),
  };
}
