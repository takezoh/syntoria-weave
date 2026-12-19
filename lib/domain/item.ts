import type {
  ItemStatus, Item, ItemActor, ItemDelta, ItemPerspective, ItemSnapshot,
  ItemComment, ItemType, Perspective, Tag,
} from '../data/types';
import {
  actionOrder, booleanFlag, canonical, catalogName, dateDefer, description,
  exact, fail, id, instant, object, zone,
} from './values';
import {
  evaluatePerspectiveQuery, indexTags, normalizePerspectiveQuery, perspectiveReferenceIds, queryFromFilter, validatePerspectiveQueryReferences,
} from './query';
import { itemViewRank, orderItemsForView } from './order';

export type ItemTransitionContext = Readonly<{ revision: number; now: string; actor: ItemActor }>;

export function itemType(value: unknown): ItemType {
  if (value !== 'action' && value !== 'project') fail('invalid_input', 'Item type must be action or project.');
  return value;
}

/** `list` is the default and is normalized to no member; only `timeline` is stored. */
export function perspectiveView(value: unknown): 'timeline' | undefined {
  if (value === undefined || value === 'list') return undefined;
  if (value === 'timeline') return 'timeline';
  return fail('invalid_input', 'Perspective view must be list or timeline.');
}

function status(value: unknown): ItemStatus {
  if (value === 'active' || value === 'on-hold' || value === 'completed' || value === 'dropped') return value;
  return fail('invalid_input', 'Invalid Item status.');
}

function nullableId(value: unknown) {
  return value === null ? null : id(value);
}

function supplied<T>(input: Record<string, unknown>, key: string, parse: (value: unknown) => T, fallback: T): T {
  return Object.hasOwn(input, key) ? parse(input[key]) : fallback;
}

export function validateItemGraph(items: readonly Item[]) {
  const byId = new Map(items.map(item => [item.id, item]));
  if (byId.size !== items.length) fail('invalid_graph', 'Duplicate Item ID.');
  const counts = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  const names = new Set<string>();
  const ready: string[] = [];
  for (const item of items) {
    const parent = item.parent_id === null ? null : byId.get(item.parent_id);
    if (item.parent_id !== null && !parent) fail('not_found', 'Parent Item does not exist.', 404);
    if (item.project_id !== null && !byId.has(item.project_id)) fail('not_found', 'Membership Item does not exist.', 404);
    if (parent?.status === 'completed' && unfinished(item.status))
      fail('invalid_graph', 'A completed Item cannot contain unfinished children.');
    const references = new Set([item.parent_id, item.project_id].filter(ref => ref !== null));
    counts.set(item.id, references.size);
    if (!references.size) ready.push(item.id);
    for (const ref of references) {
      const children = dependents.get(ref) ?? [];
      children.push(item.id);
      dependents.set(ref, children);
    }
    if (item.type === 'project') {
      const key = JSON.stringify([item.parent_id, item.title]);
      if (names.has(key)) fail('duplicate_name', 'A sibling project already uses that name.', 409);
      names.add(key);
    }
  }
  for (const ref of ready) {
    for (const dependent of dependents.get(ref) ?? []) {
      const count = counts.get(dependent)! - 1;
      counts.set(dependent, count);
      if (count === 0) ready.push(dependent);
    }
  }
  if (ready.length !== items.length) fail('cycle', 'Parent and membership links form a cycle.');
}

/** Items that a write leaves deferred past their due time; the preview advises before saving. Pure. */
export function deferBeyondDueWarnings(items: readonly Item[]) {
  return items.flatMap(item => item.due_at !== null && item.defer_until !== null && Date.parse(item.defer_until) > Date.parse(item.due_at)
    ? [{id: item.id, due_at: item.due_at}]
    : []);
}

export function unfinished(value: ItemStatus) {
  return value === 'active' || value === 'on-hold';
}

function siblingOrder<T extends { id: string; parent_id: string | null }>(
  peers: readonly T[], key: string, parent: string | null, order: (peer: T) => number,
) {
  const last = peers.reduce((max, peer) => peer.id === key || peer.parent_id !== parent ? max : Math.max(max, order(peer)), -1);
  return actionOrder(last + 1);
}

function putItem(snapshot: ItemSnapshot, input: Record<string, unknown>, context: ItemTransitionContext): readonly ItemDelta[] {
  exact(input, ['kind', 'id', 'type', 'title', 'parent_id', 'project_id', 'status', 'due_at', 'defer_until',
    'defer_date', 'timezone', 'notes', 'metadata', 'description', 'order', 'project_order', 'flagged']);
  const key = id(input.id);
  const before = snapshot.items.find(row => row.id === key) ?? null;
  const type = supplied(input, 'type', itemType, before?.type ?? 'action');
  const parent = supplied(input, 'parent_id', nullableId, before?.parent_id ?? null);
  const project = supplied(input, 'project_id', nullableId, before?.project_id ?? null);
  const title = supplied(input, 'title', catalogName, before?.title ?? '');
  if (!title || (type === 'project' && catalogName(title) !== title)) fail('invalid_input', 'A valid title is required.');
  if (Object.hasOwn(input, 'defer_date') !== Object.hasOwn(input, 'timezone')
      || (Object.hasOwn(input, 'defer_date') && Object.hasOwn(input, 'defer_until')))
    fail('invalid_input', 'Set defer_until or provide defer_date with timezone.');
  const defer = Object.hasOwn(input, 'defer_date')
    ? dateDefer(input.defer_date, zone(input.timezone))
    : supplied(input, 'defer_until', instant, before?.defer_until ?? null);
  const order = Object.hasOwn(input, 'order') ? actionOrder(input.order)
    : before && before.parent_id === parent && (parent !== null || before.project_id === project) ? before.order
    : siblingOrder(snapshot.items.filter(row => row.type === 'action' && (parent !== null || row.project_id === project)), key, parent, row => row.order);
  const projectOrder = supplied(input, 'project_order', actionOrder, before?.project_order ?? null);
  const placement = type === 'project' ? { type, project_order: projectOrder
    ?? siblingOrder(snapshot.items.filter(row => row.type === 'project'), key, parent, row => row.project_order) } as const
    : { type, project_order: projectOrder } as const;
  const after: Item = {
    id: key, ...placement, title, parent_id: parent, project_id: project,
    status: supplied(input, 'status', status, before?.status ?? 'active'),
    due_at: supplied(input, 'due_at', instant, before?.due_at ?? null),
    defer_until: defer,
    notes: supplied(input, 'notes', description, before?.notes ?? ''),
    metadata: supplied(input, 'metadata', description, before?.metadata ?? ''),
    description: supplied(input, 'description', description, before?.description ?? ''),
    order,
    flagged: supplied(input, 'flagged', booleanFlag, before?.flagged ?? false),
    revision: context.revision,
    created_at: before?.created_at ?? context.now,
    updated_at: context.now,
    provenance: { created_by: before ? before.provenance.created_by : context.actor, updated_by: context.actor },
  };
  const changes: ItemDelta[] = [{ table: 'items', before, after }];
  if (input.status === 'completed') {
    const children = new Map<string, Item[]>();
    for (const row of snapshot.items) {
      if (row.parent_id === null || row.id === key) continue;
      const group = children.get(row.parent_id) ?? [];
      group.push(row);
      children.set(row.parent_id, group);
    }
    const pending = [key];
    for (const ancestor of pending) {
      for (const row of children.get(ancestor) ?? []) {
        pending.push(row.id);
        if (row.status !== 'completed') changes.push({
          table: 'items', before: row,
          after: { ...row, status: 'completed', revision: context.revision, updated_at: context.now,
            provenance: { ...row.provenance, updated_by: context.actor } },
        });
      }
    }
  }
  return changes;
}

function postComment(snapshot: ItemSnapshot, input: Record<string, unknown>, context: ItemTransitionContext): readonly ItemDelta[] {
  exact(input, ['kind', 'id', 'item_id', 'text']);
  const key = id(input.id);
  const item = id(input.item_id);
  if (!snapshot.items.some(row => row.id === item)) fail('not_found', 'Item does not exist.', 404);
  if (snapshot.comments.some(comment => comment.item_id === item && comment.id === key)) fail('duplicate_id', 'Comment ID already exists.', 409);
  const text = description(input.text);
  if (!text.trim()) fail('invalid_input', 'Comment text is required.');
  return [{
    table: 'comments', before: null,
    after: { id: key, item_id: item, text, author: context.actor, created_at: context.now, revision: context.revision },
  }];
}

function putTag(snapshot: ItemSnapshot, input: Record<string, unknown>, context: ItemTransitionContext): readonly ItemDelta[] {
  exact(input, ['kind', 'id', 'name', 'description', 'parent_id', 'order']);
  const key = id(input.id);
  const before = snapshot.tags.find(row => row.id === key) ?? null;
  const parent = supplied(input, 'parent_id', nullableId, before?.parent_id ?? null);
  const name = supplied(input, 'name', catalogName, before?.name ?? '');
  if (!name) fail('invalid_input', 'A valid tag name is required.');
  const after: Tag = {
    id: key, parent_id: parent, name, description: supplied(input, 'description', description, before?.description ?? ''),
    order: Object.hasOwn(input, 'order') ? actionOrder(input.order)
      : before && before.parent_id === parent ? before.order : siblingOrder(snapshot.tags, key, parent, row => row.order),
    revision: context.revision, created_at: before?.created_at ?? context.now, updated_at: context.now,
  };
  return [{ table: 'tags', before, after }];
}

function setTag(snapshot: ItemSnapshot, input: Record<string, unknown>, context: ItemTransitionContext): readonly ItemDelta[] {
  exact(input, ['kind', 'item_id', 'tag_id', 'assigned']);
  const item = id(input.item_id);
  const tag = id(input.tag_id);
  if (!snapshot.items.some(row => row.id === item) || !snapshot.tags.some(row => row.id === tag))
    fail('not_found', 'Item or tag does not exist.', 404);
  const before = snapshot.assignments.find(row => row.item_id === item && row.tag_id === tag) ?? null;
  const assigned = booleanFlag(input.assigned);
  return assigned
    ? before ? [] : [{ table: 'assignments', before, after: { item_id: item, tag_id: tag, revision: context.revision } }]
    : before ? [{ table: 'assignments', before, after: null }] : [];
}

function putPerspective(snapshot: ItemSnapshot, input: Record<string, unknown>, context: ItemTransitionContext): readonly ItemDelta[] {
  exact(input, ['kind', 'id', 'name', 'description', 'type', 'query', 'view']);
  const key = id(input.id);
  const before = snapshot.perspectives.find(row => row.definition.id === key) ?? null;
  const name = supplied(input, 'name', catalogName, before?.definition.name ?? '');
  if (!name) fail('invalid_input', 'A perspective name is required.');
  const base = {
    id: key, name, description: supplied(input, 'description', description, before?.definition.description ?? ''),
    revision: context.revision, created_at: before?.definition.created_at ?? context.now, updated_at: context.now,
  };
  const definition: Perspective = Object.hasOwn(input, 'query') || !before
    ? { ...base, definition_version: 2, query: supplied(input, 'query', normalizePerspectiveQuery, before ? perspectiveQuery(before.definition) : {}) }
    : before.definition.definition_version === 1
      ? { ...base, definition_version: 1, filter: structuredClone(before.definition.filter) }
      : { ...base, definition_version: 2, query: structuredClone(before.definition.query) };
  const view = Object.hasOwn(input, 'view') ? perspectiveView(input.view) : before?.view;
  const after: ItemPerspective = {
    definition,
    type: supplied(input, 'type', value => value === null ? null : itemType(value), before?.type ?? null),
    ...(view === 'timeline' ? { view: 'timeline' } : {}),
  };
  return [{ table: 'perspectives', before, after }];
}

function perspectiveQuery(definition: Perspective) {
  return definition.definition_version === 2 ? definition.query : queryFromFilter(definition.filter);
}

export function validateItemSnapshot(snapshot: ItemSnapshot) {
  validateItemGraph(snapshot.items);
  const items = new Set(snapshot.items.map(row => row.id));
  const tags = new Set(snapshot.tags.map(row => row.id));
  const names = new Set<string>();
  const tagParents = new Map(snapshot.tags.map(row => [row.id, row.parent_id]));
  const checked = new Set<string>();
  for (const tag of snapshot.tags) {
    const name = JSON.stringify([tag.parent_id, tag.name]);
    if (names.has(name)) fail('duplicate_name', 'A sibling tag already uses that name.', 409);
    names.add(name);
    const path = new Set<string>();
    let current: string | null = tag.id;
    while (current !== null && !checked.has(current)) {
      if (path.has(current)) fail('cycle', 'Tag links form a cycle.');
      path.add(current);
      const parent = tagParents.get(current);
      if (parent === undefined) fail('not_found', 'Parent tag does not exist.', 404);
      current = parent;
    }
    for (const key of path) checked.add(key);
  }
  for (const row of snapshot.assignments) {
    if (!items.has(row.item_id) || !tags.has(row.tag_id)) fail('invalid_graph', 'A tag assignment still refers to the removed record.');
  }
  for (const row of snapshot.comments) {
    if (!items.has(row.item_id)) fail('invalid_graph', 'A Comment still refers to the removed record.');
  }
  const refs = { memberships: snapshot.items, tags: snapshot.tags };
  for (const view of snapshot.perspectives) {
    if (view.view !== undefined && view.view !== 'timeline') fail('invalid_state', 'Stored Perspective view is invalid.');
    validatePerspectiveQueryReferences(refs, perspectiveQuery(view.definition));
  }
}

function mutate<T>(rows: readonly T[], change: { before: T | null; after: T | null }, key: (row: T) => string) {
  const ref = change.after ?? change.before;
  if (ref === null) return rows;
  const remaining = rows.filter(row => key(row) !== key(ref));
  return change.after === null ? remaining : [...remaining, change.after];
}

const keyOf = {
  items: (row: Item) => row.id,
  comments: (row: ItemComment) => row.item_id + ':' + row.id,
  tags: (row: Tag) => row.id,
  assignments: (row: ItemSnapshot['assignments'][number]) => row.item_id + ':' + row.tag_id,
  perspectives: (row: ItemPerspective) => row.definition.id,
};

export function itemDeltaKey(delta: ItemDelta): string {
  switch (delta.table) {
    case 'items': return keyOf.items((delta.after ?? delta.before)!);
    case 'comments': return keyOf.comments((delta.after ?? delta.before)!);
    case 'tags': return keyOf.tags((delta.after ?? delta.before)!);
    case 'assignments': return keyOf.assignments((delta.after ?? delta.before)!);
    case 'perspectives': return keyOf.perspectives((delta.after ?? delta.before)!);
  }
}

function applyChanges(snapshot: ItemSnapshot, changes: readonly ItemDelta[]): ItemSnapshot {
  const itemChanges = new Map(changes.flatMap(change => change.table === 'items'
    ? [[(change.after ?? change.before)!.id, change.after] as const] : []));
  const updatedItems = snapshot.items.flatMap(row => itemChanges.has(row.id) ? itemChanges.get(row.id) ?? [] : row);
  const existingItems = new Set(snapshot.items.map(row => row.id));
  for (const [key, row] of itemChanges) if (row && !existingItems.has(key)) updatedItems.push(row);
  const other = changes.reduce((state, change) => {
    if (change.table === 'comments') return { ...state, comments: mutate(state.comments, change, keyOf.comments) };
    if (change.table === 'tags') return { ...state, tags: mutate(state.tags, change, keyOf.tags) };
    if (change.table === 'assignments') return { ...state, assignments: mutate(state.assignments, change, keyOf.assignments) };
    if (change.table === 'perspectives') return { ...state, perspectives: mutate(state.perspectives, change, keyOf.perspectives) };
    return state;
  }, snapshot);
  return { ...other, items: updatedItems };
}

function validateChanges(snapshot: ItemSnapshot, changes: readonly ItemDelta[]) {
  validateItemSnapshot(applyChanges(snapshot, changes));
  return changes;
}

export function planItemChange(snapshot: ItemSnapshot, value: unknown, context: ItemTransitionContext): readonly ItemDelta[] {
  const input = object(value);
  switch (input.kind) {
    case 'put_item': return validateChanges(snapshot, putItem(snapshot, input, context));
    case 'post_comment': return postComment(snapshot, input, context);
    case 'put_tag': return validateChanges(snapshot, putTag(snapshot, input, context));
    case 'set_item_tag': return setTag(snapshot, input, context);
    case 'put_perspective': return validateChanges(snapshot, putPerspective(snapshot, input, context));
    case 'remove_tag': {
      exact(input, ['kind', 'id']);
      const key = id(input.id);
      const before = snapshot.tags.find(tag => tag.id === key);
      if (!before) fail('not_found', 'Tag does not exist.', 404);
      if (snapshot.tags.some(tag => tag.parent_id === key) || snapshot.assignments.some(row => row.tag_id === key)
          || snapshot.perspectives.some(view => perspectiveReferenceIds(perspectiveQuery(view.definition)).tag_ids.includes(key)))
        fail('tag_in_use', 'Remove the Tag from child Tags, Item assignments and saved Views first.', 409);
      return [{ table: 'tags', before, after: null }];
    }
    case 'remove_perspective': {
      exact(input, ['kind', 'id']);
      const key = id(input.id);
      const before = snapshot.perspectives.find(row => row.definition.id === key);
      if (!before) fail('not_found', 'Perspective does not exist.', 404);
      return [{ table: 'perspectives', before, after: null }];
    }
    default: return fail('invalid_input', 'Unknown Item operation.');
  }
}

export function planItemChanges(snapshot: ItemSnapshot, inputs: readonly unknown[], context: ItemTransitionContext): readonly ItemDelta[] {
  if (inputs.length === 1) return planItemChange(snapshot, inputs[0], context);
  let current = snapshot;
  const changes: ItemDelta[] = [];
  const touched = new Set<string>();
  for (const input of inputs) {
    const step = planItemChange(current, input, context);
    for (const delta of step) {
      const key = delta.table + ':' + itemDeltaKey(delta);
      if (touched.has(key)) fail('invalid_input', 'A batch can change each record only once.');
      touched.add(key);
      changes.push(delta);
    }
    current = applyChanges(current, step);
  }
  return changes;
}

function currentRecord<T>(rows: readonly T[], change: { before: T | null; after: T | null }, key: (row: T) => string) {
  const ref = change.after ?? change.before;
  return ref === null ? null : rows.find(row => key(row) === key(ref)) ?? null;
}

/** The Undo rule: a record still holds the state the original change left. Shared by writes and the feed. */
function holdsChangedState(snapshot: ItemSnapshot, change: ItemDelta) {
  switch (change.table) {
    case 'items': return canonical(currentRecord(snapshot.items, change, keyOf.items)) === canonical(change.after);
    case 'comments': return canonical(currentRecord(snapshot.comments, change, keyOf.comments)) === canonical(change.after);
    case 'tags': return canonical(currentRecord(snapshot.tags, change, keyOf.tags)) === canonical(change.after);
    case 'assignments': return canonical(currentRecord(snapshot.assignments, change, keyOf.assignments)) === canonical(change.after);
    case 'perspectives': return canonical(currentRecord(snapshot.perspectives, change, keyOf.perspectives)) === canonical(change.after);
  }
}

/** Whether a later change to any record in this operation would be lost by Undoing it. Pure. */
export function itemUndoConflicts(snapshot: ItemSnapshot, original: readonly ItemDelta[]) {
  return original.some(change => !holdsChangedState(snapshot, change));
}

/** Whether any changed record's latest version belongs to a later revision; Undo separately compares current state to after. */
export function itemUndoConflictsForVersions(original: readonly ItemDelta[], latestVersions: readonly string[]) {
  const latest = new Set(latestVersions);
  return original.some(change => !latest.has(change.table + ':' + itemDeltaKey(change)));
}

function undoRecord<T>(
  rows: readonly T[], change: { before: T | null; after: T | null },
  key: (row: T) => string, restore: (row: T) => T,
) {
  const current = currentRecord(rows, change, key);
  if (canonical(current) !== canonical(change.after)) fail('undo_conflict', 'A later operation changed this record.', 409);
  return { before: current, after: change.before === null ? null : restore(change.before) };
}

export function planItemUndo(snapshot: ItemSnapshot, original: readonly ItemDelta[], context: ItemTransitionContext): readonly ItemDelta[] {
  const stamp = { revision: context.revision, updated_at: context.now };
  const changes = [...original].reverse().map((change): ItemDelta => {
    switch (change.table) {
      case 'items': return { table: 'items', ...undoRecord(snapshot.items, change, keyOf.items, row => ({
        ...row, ...stamp, provenance: { ...row.provenance, updated_by: context.actor },
      })) };
      case 'comments': return { table: 'comments', ...undoRecord(snapshot.comments, change, keyOf.comments, row => ({ ...row, revision: context.revision })) };
      case 'tags': return { table: 'tags', ...undoRecord(snapshot.tags, change, keyOf.tags, row => ({ ...row, ...stamp })) };
      case 'assignments': return { table: 'assignments', ...undoRecord(snapshot.assignments, change, keyOf.assignments, row => ({ ...row, revision: context.revision })) };
      case 'perspectives': return { table: 'perspectives', ...undoRecord(snapshot.perspectives, change, keyOf.perspectives, row => ({
        ...row, definition: { ...row.definition, ...stamp },
      })) };
    }
  });
  return validateChanges(snapshot, changes);
}

export function evaluateItemPerspective(snapshot: ItemSnapshot, perspective: ItemPerspective, now: string) {
  return evaluateItemView(snapshot, perspectiveQuery(perspective.definition), perspective.type, now);
}

export function evaluateItemView(snapshot: ItemSnapshot, query: unknown, type: ItemType | null, now: string) {
  const byId = new Map(snapshot.items.map(row => [row.id, row]));
  const deferred = new Map<string, boolean>();
  function isDeferred(item: Item) {
    const chain: Item[] = [];
    let current: Item | undefined = item;
    while (current && !deferred.has(current.id)) {
      chain.push(current);
      current = current.parent_id === null ? undefined : byId.get(current.parent_id);
    }
    let hidden = current ? deferred.get(current.id)! : false;
    for (const row of chain.reverse()) {
      hidden ||= row.defer_until !== null && row.defer_until > now;
      deferred.set(row.id, hidden);
    }
    return hidden;
  }
  const rows = orderItemsForView(snapshot.items).filter(row => type === null || row.type === type)
    .map(row => ({ ...row, is_deferred: isDeferred(row) }));
  const refs = { memberships: snapshot.items, tags: snapshot.tags, tagsByItem: indexTags(snapshot.assignments, row => row.item_id) };
  return evaluatePerspectiveQuery(refs, rows, query, itemViewRank);
}
