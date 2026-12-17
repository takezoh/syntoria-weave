import type {UiResult, UiSnapshot} from './types';
import {validateThreadPostText} from './thread';

/**
 * Pure planning of widget commands into Item change inputs. Every change is a `put_item`, `put_tag` or
 * `set_item_tag` instruction that the Item store validates. No effects, no clock.
 */
export type ItemChange = Readonly<Record<string, unknown>>;
export type ItemPlan = Readonly<{changes: readonly ItemChange[]; resolved?: UiResult['resolved']}>;

/** Placeholder ID for previews, which reserve no identifiers. */
export const PREVIEW_ITEM_ID = '00000000-0000-4000-8000-000000000000';

type Row = Readonly<{id: string; parent_id: string | null}>;
type ActionRow = Row & Readonly<{project_id: string | null; order: number; parent_id: string | null}>;

function fail(code: string, message: string, status?: number): never {
  throw Object.assign(new Error(message), {code, status});
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string') fail('invalid_input', `${field} must be text.`);
  return value;
}

function optionalText(payload: Record<string, unknown>, field: string, fallback: string): string {
  return payload[field] === undefined ? fallback : text(payload[field], field);
}

function nullableId(payload: Record<string, unknown>, field: string): string | null {
  const value = payload[field];
  return value === undefined || value === null ? null : text(value, field);
}

function nextRank<T>(peers: readonly T[], rank: (row: T) => number): number {
  return peers.length ? peers.reduce((max, row) => Math.max(max, rank(row)), 0) + 1 : 0;
}

/** Sibling rank of an Action: the ordinary next position under the same parent, or within the project at the top level. */
function nextActionOrder(actions: readonly ActionRow[], parent: string | null, projectId: string | null, exclude?: string): number {
  const peers = actions.filter(row => row.id !== exclude && row.parent_id === parent && (parent !== null || row.project_id === projectId));
  return nextRank(peers, row => row.order);
}

function nextCatalogOrder<T extends Row>(rows: readonly T[], parent: string | null, rank: (row: T) => number, exclude?: string): number {
  return nextRank(rows.filter(row => row.parent_id === parent && row.id !== exclude), rank);
}

function createAction(snapshot: UiSnapshot, payload: Record<string, unknown>, id: string): ItemChange[] {
  const title = text(payload.title, 'title');
  const parent = nullableId(payload, 'parent_id');
  const project = nullableId(payload, 'project_id');
  const tags = Array.isArray(payload.tag_ids) ? payload.tag_ids.map(value => text(value, 'tag_id')) : [];
  const order = Object.hasOwn(payload, 'order') ? payload.order : nextActionOrder(snapshot.actions, parent, project);
  return [
    {
      kind: 'put_item', id, type: 'action', title, notes: optionalText(payload, 'notes', ''), flagged: payload.flagged === true,
      parent_id: parent, project_id: project, order,
    },
    ...tags.map(tag => ({kind: 'set_item_tag', item_id: id, tag_id: tag, assigned: true})),
  ];
}

/** Containment-aware placement of Actions: the same rules the Item store applies to selected sibling groups. */
export function actionMoveChanges(actions: readonly ActionRow[], payload: Record<string, unknown>): ItemChange[] {
  if (!Array.isArray(payload.ids) || !payload.ids.length) fail('invalid_input', 'Select at least one action to move.');
  const ids = payload.ids.map(value => text(value, 'id'));
  if (new Set(ids).size !== ids.length) fail('invalid_input', 'Moving action IDs must be unique.');
  const byId = new Map(actions.map(row => [row.id, row]));
  const find = (value: unknown) => {
    const row = byId.get(text(value, 'id'));
    if (!row) fail('not_found', 'The action is no longer available.', 404);
    return row;
  };
  const ancestorsOf = (row: ActionRow): ActionRow[] => {
    const out: ActionRow[] = [];
    for (let parent = row.parent_id; parent && !out.some(item => item.id === parent); parent = byId.get(parent)?.parent_id ?? null) out.push(byId.get(parent)!);
    return out;
  };
  const selectedIds = new Set(ids);
  const selected = ids.map(find);
  const roots = selected.filter(row => !ancestorsOf(row).some(ancestor => selectedIds.has(ancestor.id)));
  const rootIds = new Set(roots.map(row => row.id));
  const placement = payload.placement;
  if (!['before', 'after', 'inside', 'root'].includes(placement as string)) fail('invalid_input', 'Choose a valid move destination.');
  if (placement === 'root' && 'anchor_id' in payload) fail('invalid_input', 'Top-level movement does not accept an anchor.');
  const anchor = placement === 'root' ? null : find(payload.anchor_id);
  if (anchor && (rootIds.has(anchor.id) || ancestorsOf(anchor).some(ancestor => rootIds.has(ancestor.id)))) fail('cycle', 'An action cannot move into its own subtree.');
  const compare = (a: ActionRow, b: ActionRow) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const groups: {parent: string | null; project: string | null; incoming: ActionRow[]}[] = [];
  if (placement === 'root') {
    for (const root of roots) {
      const group = groups.find(candidate => candidate.project === root.project_id);
      if (group) group.incoming.push(root); else groups.push({parent: null, project: root.project_id, incoming: [root]});
    }
  } else {
    const parent = placement === 'inside' ? anchor!.id : anchor!.parent_id;
    const project = parent === null ? anchor!.project_id : null;
    if (parent === null && roots.some(row => row.project_id !== project)) fail('invalid_input', 'Root actions can only be reordered within their own Project.');
    groups.push({parent, project, incoming: roots});
  }
  const changes: ItemChange[] = [];
  for (const group of groups) {
    const siblings = actions.filter(row => row.parent_id === group.parent && (group.parent !== null || row.project_id === group.project)).sort(compare);
    const remaining = siblings.filter(row => !rootIds.has(row.id));
    let index = remaining.length;
    if (placement === 'before' || placement === 'after') {
      index = remaining.findIndex(row => row.id === anchor!.id);
      if (index < 0) fail('invalid_input', 'The move anchor is not a destination sibling.');
      if (placement === 'after') index++;
    }
    const arranged = [...remaining.slice(0, index), ...group.incoming, ...remaining.slice(index)];
    if (siblings.length === arranged.length && siblings.every((row, position) => row.id === arranged[position].id) && group.incoming.every(row => row.parent_id === group.parent)) continue;
    arranged.forEach((row, order) => {
      if (row.parent_id !== group.parent || row.order !== order) changes.push({kind: 'put_item', id: row.id, parent_id: group.parent, order});
    });
  }
  return changes;
}

/**
 * Catalog placement for projects and tags. `rank` and `write` select the kind's own fields: projects keep
 * their rank in `project_order` and tags in `order`.
 */
function catalogMoveChanges<T extends Row>(rows: readonly T[], payload: Record<string, unknown>, rank: (row: T) => number, label: (row: T) => string, write: (row: T, parent: string | null, order: number) => ItemChange): ItemChange[] {
  const byId = new Map(rows.map(row => [row.id, row]));
  const target = byId.get(text(payload.id, 'id'));
  if (!target) fail('not_found', 'Catalog is unavailable.', 404);
  const descendantsOf = (id: string): string[] => {
    const out = [id];
    for (let i = 0; i < out.length; i++) for (const row of rows) if (row.parent_id === out[i] && !out.includes(row.id)) out.push(row.id);
    return out;
  };
  if (Object.hasOwn(payload, 'parent_id')) {
    if (Object.hasOwn(payload, 'placement') || Object.hasOwn(payload, 'anchor_id')) fail('invalid_input', 'parent_id is exclusive with relative placement.');
    const parent = payload.parent_id === null ? null : text(payload.parent_id, 'parent_id');
    if (parent && !byId.has(parent)) fail('not_found', 'Parent Catalog is unavailable.', 404);
    if (parent && descendantsOf(target.id).includes(parent)) fail('cycle', 'A Catalog cannot move into its own subtree.');
    return target.parent_id === parent ? [] : [write(target, parent, nextCatalogOrder(rows, parent, rank, target.id))];
  }
  const placement = payload.placement;
  if (!['before', 'after', 'inside', 'root'].includes(String(placement))) fail('invalid_input', 'Choose a valid Catalog placement.');
  if (placement === 'root' && Object.hasOwn(payload, 'anchor_id')) fail('invalid_input', 'root forbids anchor_id.');
  const anchor = placement === 'root' ? null : byId.get(text(payload.anchor_id, 'anchor_id'));
  if (placement !== 'root' && !anchor) fail('not_found', 'Catalog destination is unavailable.', 404);
  if (anchor && descendantsOf(target.id).includes(anchor.id)) fail('cycle', 'A Catalog cannot move into its own subtree.');
  const parent = placement === 'inside' ? anchor!.id : anchor?.parent_id ?? null;
  const original = rows.filter(row => row.parent_id === parent).sort((a, b) => rank(a) - rank(b) || (label(a) < label(b) ? -1 : label(a) > label(b) ? 1 : 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const arranged = original.filter(row => row.id !== target.id);
  const index = placement === 'before' ? arranged.findIndex(row => row.id === anchor!.id) : placement === 'after' ? arranged.findIndex(row => row.id === anchor!.id) + 1 : arranged.length;
  arranged.splice(index, 0, target);
  if (target.parent_id === parent && original.length === arranged.length && original.every((row, position) => row.id === arranged[position].id)) return [];
  return arranged.flatMap((row, order) => row.parent_id !== parent || rank(row) !== order ? [write(row, parent, order)] : []);
}

/** Item ids of a classification command: a multi-select sends `ids`, a single-item command sends `id`. */
function itemIds(payload: Record<string, unknown>): string[] {
  if (payload.ids === undefined) return [text(payload.id, 'id')];
  if (!Array.isArray(payload.ids) || payload.ids.length === 0) fail('invalid_input', 'ids must be a non-empty list.');
  return payload.ids.map(id => text(id, 'ids'));
}

/**
 * Plans the Item changes for one widget command. `createdId` is used only when the command creates a record.
 * Returns no changes when the command only resolves an existing catalog record.
 */
export function planItemWrite(kind: string, payload: Record<string, unknown>, snapshot: UiSnapshot, createdId: string): ItemPlan {
  const actions = snapshot.actions;
  const projects = snapshot.projects;
  const tags = snapshot.tags;
  switch (kind) {
    case 'add': return {changes: createAction(snapshot, payload, createdId), resolved: {actions: [{id: createdId}]}};
    case 'edit': {
      const id = text(payload.id, 'id');
      const current = actions.find(row => row.id === id);
      if (!current) fail('not_found', 'The action is no longer available.');
      const change: Record<string, unknown> = {kind: 'put_item', id};
      for (const field of ['title', 'notes', 'flagged', 'due_at'] as const) if (Object.hasOwn(payload, field)) change[field] = payload[field];
      if (Object.hasOwn(payload, 'order')) change.order = payload.order;
      if (Object.hasOwn(payload, 'parent_id')) {
        change.parent_id = payload.parent_id;
        if (!Object.hasOwn(payload, 'order') && payload.parent_id !== current.parent_id) change.order = nextActionOrder(actions, nullableId(payload, 'parent_id'), current.project_id, current.id);
      }
      return {changes: [change]};
    }
    case 'status': return {changes: [{kind: 'put_item', id: text(payload.id, 'id'), status: payload.status}]};
    case 'post_thread': {
      const itemId = text(payload.item_id, 'item_id');
      const postText = text(payload.text, 'text');
      const invalid = validateThreadPostText(postText);
      if (invalid) fail('invalid_input', invalid);
      return {changes: [{kind: 'post_thread', id: createdId, item_id: itemId, text: postText, reply_to: nullableId(payload, 'reply_to')}]};
    }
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
    case 'action_project': {
      const project_id = nullableId(payload, 'project_id');
      return {changes: itemIds(payload).map(id => ({kind: 'put_item', id, project_id}))};
    }
    case 'action_tag': {
      const tag_id = text(payload.tag_id, 'tag_id');
      return {changes: itemIds(payload).map(item_id => ({kind: 'set_item_tag', item_id, tag_id, assigned: payload.enabled === true}))};
    }
    case 'action_move': return {changes: actionMoveChanges(actions, payload)};
    case 'project_add': {
      const parent = nullableId(payload, 'parent_id');
      return {
        changes: [{
          kind: 'put_item', id: createdId, type: 'project', title: text(payload.name, 'name'), description: optionalText(payload, 'description', ''),
          parent_id: parent, project_order: nextCatalogOrder(projects, parent, row => row.project_order),
        }],
        resolved: {project: {id: createdId, created: true}},
      };
    }
    case 'tag_add': {
      const parent = nullableId(payload, 'parent_id');
      return {
        changes: [{kind: 'put_tag', id: createdId, name: text(payload.name, 'name'), description: optionalText(payload, 'description', ''), parent_id: parent, order: nextCatalogOrder(tags, parent, row => row.order)}],
        resolved: {tag: {id: createdId, created: true}},
      };
    }
    case 'project_get_or_create':
    case 'tag_get_or_create': {
      const type = kind === 'project_get_or_create' ? 'project' : 'tag';
      const name = text(payload.name, 'name');
      const parent = nullableId(payload, 'parent_id');
      const existing = type === 'project'
        ? projects.find(row => row.parent_id === parent && row.title === name)
        : tags.find(row => row.parent_id === parent && row.name === name);
      if (existing) return {changes: [], resolved: {[type]: {id: existing.id, created: false}}};
      return planItemWrite(type + '_add', {name, parent_id: parent, description: payload.description}, snapshot, createdId);
    }
    case 'project_edit': {
      const change: Record<string, unknown> = {kind: 'put_item', id: text(payload.id, 'id')};
      if (Object.hasOwn(payload, 'name')) change.title = payload.name;
      if (Object.hasOwn(payload, 'description')) change.description = payload.description;
      return {changes: [change]};
    }
    case 'tag_edit': {
      const change: Record<string, unknown> = {kind: 'put_tag', id: text(payload.id, 'id')};
      if (Object.hasOwn(payload, 'name')) change.name = payload.name;
      if (Object.hasOwn(payload, 'description')) change.description = payload.description;
      return {changes: [change]};
    }
    case 'project_move': return {changes: catalogMoveChanges(projects, payload, row => row.project_order, row => row.title, (row, parent, order) => ({kind: 'put_item', id: row.id, parent_id: parent, project_order: order}))};
    case 'tag_move': return {changes: catalogMoveChanges(tags, payload, row => row.order, row => row.name, (row, parent, order) => ({kind: 'put_tag', id: row.id, parent_id: parent, order}))};
    default: return fail('invalid_input', 'This change is not supported.');
  }
}

/** Wire input for a planned change list: one change uses `change`, several use an ordered `changes` batch. */
export function changeArguments(changes: readonly ItemChange[]): Record<string, unknown> {
  return changes.length === 1 ? {change: changes[0]} : {changes: [...changes]};
}
