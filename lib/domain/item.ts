import type {
  ActionStatus, Item, ItemActor, ItemDelta, ItemPerspective, ItemSnapshot,
  ItemThreadPost, ItemType, Perspective, PerspectiveFilter, Tag,
} from '../data/types';
import {
  actionOrder, actionTitle, booleanFlag, canonical, catalogName, dateDefer, description,
  exact, fail, id, instant, object, orderedActions, perspectiveFilter, zone,
} from './core';
import {
  evaluatePerspectiveQuery, normalizePerspectiveQuery, validatePerspectiveQueryReferences, type PerspectiveQueryCatalog,
} from './perspective-query';

export type ItemTransitionContext = Readonly<{ revision: number; now: string; actor: ItemActor }>;

export function itemType(value: unknown): ItemType {
  if (value !== 'action' && value !== 'project') fail('invalid_input', 'Item type must be action or project.');
  return value;
}

function status(value: unknown): ActionStatus {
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

export function unfinished(value: ActionStatus) {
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
  const title = supplied(input, 'title', type === 'project' ? catalogName : actionTitle, before?.title ?? '');
  if (!title || (type === 'project' && catalogName(title) !== title)) fail('invalid_input', 'A valid title is required.');
  if (Object.hasOwn(input, 'defer_date') !== Object.hasOwn(input, 'timezone')
      || (Object.hasOwn(input, 'defer_date') && Object.hasOwn(input, 'defer_until')))
    fail('invalid_input', 'Set defer_until or provide defer_date with timezone.');
  const defer = Object.hasOwn(input, 'defer_date')
    ? dateDefer(input.defer_date, zone(input.timezone))
    : supplied(input, 'defer_until', instant, before?.defer_until ?? null);
  const previousOrder = before && before.parent_id === parent && (parent !== null || before.project_id === project)
    ? before.order
    : siblingOrder(snapshot.items.filter(row => row.type === 'action' && (parent !== null || row.project_id === project)), key, parent, row => row.order);
  const projectOrder = before?.project_order ?? (type === 'project'
    ? siblingOrder(snapshot.items.filter(row => row.type === 'project'), key, parent, row => row.project_order ?? 0)
    : null);
  const after: Item = {
    id: key, type, title, parent_id: parent, project_id: project,
    status: supplied(input, 'status', status, before?.status ?? 'active'),
    due_at: supplied(input, 'due_at', instant, before?.due_at ?? null),
    defer_until: defer,
    notes: supplied(input, 'notes', description, before?.notes ?? ''),
    metadata: supplied(input, 'metadata', description, before?.metadata ?? ''),
    description: supplied(input, 'description', description, before?.description ?? ''),
    order: supplied(input, 'order', actionOrder, previousOrder),
    project_order: supplied(input, 'project_order', actionOrder, projectOrder),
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

function postThread(snapshot: ItemSnapshot, input: Record<string, unknown>, context: ItemTransitionContext): readonly ItemDelta[] {
  exact(input, ['kind', 'id', 'item_id', 'reply_to', 'text']);
  const key = id(input.id);
  const item = id(input.item_id);
  if (!snapshot.items.some(row => row.id === item)) fail('not_found', 'Item does not exist.', 404);
  if (snapshot.posts.length >= 2_000) fail('state_too_large', 'This Thread would exceed the supported size.', 413);
  if (snapshot.posts.some(post => post.item_id === item && post.id === key)) fail('duplicate_id', 'Post ID already exists.', 409);
  const reply = supplied(input, 'reply_to', nullableId, null);
  if (reply !== null && !snapshot.posts.some(post => post.id === reply && post.item_id === item))
    fail('not_found', 'Reply target does not exist in this Thread.', 404);
  const text = description(input.text);
  if (!text.trim()) fail('invalid_input', 'Post text is required.');
  return [{
    table: 'posts', before: null,
    after: { id: key, item_id: item, reply_to: reply, text, author: context.actor, created_at: context.now, revision: context.revision },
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
    order: supplied(input, 'order', actionOrder, before && before.parent_id === parent ? before.order
      : siblingOrder(snapshot.tags, key, parent, row => row.order)),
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
  if (assigned && !before && snapshot.assignments.length >= 2_000)
    fail('state_too_large', 'This Item store would exceed the assignment limit.', 413);
  return assigned
    ? before ? [] : [{ table: 'assignments', before, after: { item_id: item, tag_id: tag, revision: context.revision } }]
    : before ? [{ table: 'assignments', before, after: null }] : [];
}

function putPerspective(snapshot: ItemSnapshot, input: Record<string, unknown>, context: ItemTransitionContext): readonly ItemDelta[] {
  exact(input, ['kind', 'id', 'name', 'description', 'type', 'filter', 'query']);
  const key = id(input.id);
  const before = snapshot.perspectives.find(row => row.definition.id === key) ?? null;
  const name = supplied(input, 'name', catalogName, before?.definition.name ?? '');
  if (!name) fail('invalid_input', 'A perspective name is required.');
  const base = {
    id: key, name, description: supplied(input, 'description', description, before?.definition.description ?? ''),
    revision: context.revision, created_at: before?.definition.created_at ?? context.now, updated_at: context.now,
  };
  const hasFilter = Object.hasOwn(input, 'filter');
  const hasQuery = Object.hasOwn(input, 'query');
  if ((hasFilter && hasQuery) || (hasFilter && before?.definition.definition_version === 2))
    fail('invalid_input', 'Provide a single supported perspective definition.');
  const definition: Perspective = hasFilter ? { ...base, definition_version: 1, filter: perspectiveFilter(input.filter) }
    : hasQuery || !before ? { ...base, definition_version: 2, query: normalizePerspectiveQuery(input.query ?? {}) }
    : { ...before.definition, ...base };
  const after = { definition, type: supplied(input, 'type', value => value === null ? null : itemType(value), before?.type ?? null) };
  return [{ table: 'perspectives', before, after }];
}

function catalog(snapshot: ItemSnapshot): PerspectiveQueryCatalog {
  return {
    projects: snapshot.items.map(item => ({
      id: item.id, parent_id: item.parent_id, order: item.project_order ?? item.order, name: item.title,
      description: item.description, revision: item.revision, created_at: item.created_at, updated_at: item.updated_at,
    })),
    tags: snapshot.tags,
    action_tags: snapshot.assignments.map(row => ({ action_id: row.item_id, tag_id: row.tag_id, revision: row.revision })),
  };
}

function validateFilter(snapshot: PerspectiveQueryCatalog, filter: PerspectiveFilter) {
  if (filter.project_id && !snapshot.projects.some(row => row.id === filter.project_id))
    fail('not_found', 'Perspective membership Item does not exist.', 404);
  if (filter.tag_id && !snapshot.tags.some(row => row.id === filter.tag_id))
    fail('not_found', 'Perspective tag does not exist.', 404);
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
  const posts = new Set(snapshot.posts.map(row => row.item_id + ':' + row.id));
  for (const row of snapshot.posts) {
    if (!items.has(row.item_id) || (row.reply_to !== null && !posts.has(row.item_id + ':' + row.reply_to)))
      fail('invalid_graph', 'A Thread still refers to the removed record.');
  }
  const refs = catalog(snapshot);
  for (const view of snapshot.perspectives) {
    if (view.definition.definition_version === 1) validateFilter(refs, view.definition.filter);
    else validatePerspectiveQueryReferences(refs, view.definition.query);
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
  posts: (row: ItemThreadPost) => row.item_id + ':' + row.id,
  tags: (row: Tag) => row.id,
  assignments: (row: ItemSnapshot['assignments'][number]) => row.item_id + ':' + row.tag_id,
  perspectives: (row: ItemPerspective) => row.definition.id,
};

function validateChanges(snapshot: ItemSnapshot, changes: readonly ItemDelta[]) {
  const itemChanges = new Map(changes.flatMap(change => change.table === 'items'
    ? [[(change.after ?? change.before)!.id, change.after] as const] : []));
  const updatedItems = snapshot.items.flatMap(row => itemChanges.has(row.id) ? itemChanges.get(row.id) ?? [] : row);
  const existingItems = new Set(snapshot.items.map(row => row.id));
  for (const [key, row] of itemChanges) if (row && !existingItems.has(key)) updatedItems.push(row);
  const other = changes.reduce((state, change) => {
    if (change.table === 'posts') return { ...state, posts: mutate(state.posts, change, keyOf.posts) };
    if (change.table === 'tags') return { ...state, tags: mutate(state.tags, change, keyOf.tags) };
    if (change.table === 'assignments') return { ...state, assignments: mutate(state.assignments, change, keyOf.assignments) };
    if (change.table === 'perspectives') return { ...state, perspectives: mutate(state.perspectives, change, keyOf.perspectives) };
    return state;
  }, snapshot);
  if ([updatedItems, other.posts, other.tags, other.assignments, other.perspectives].some(rows => rows.length > 2_000))
    fail('state_too_large', 'The operation would exceed the supported graph size.', 413);
  validateItemSnapshot({ ...other, items: updatedItems });
  return changes;
}

export function planItemChange(snapshot: ItemSnapshot, value: unknown, context: ItemTransitionContext): readonly ItemDelta[] {
  const input = object(value);
  switch (input.kind) {
    case 'put_item': return validateChanges(snapshot, putItem(snapshot, input, context));
    case 'post_thread': return postThread(snapshot, input, context);
    case 'put_tag': return validateChanges(snapshot, putTag(snapshot, input, context));
    case 'set_item_tag': return setTag(snapshot, input, context);
    case 'put_perspective': return validateChanges(snapshot, putPerspective(snapshot, input, context));
    default: return fail('invalid_input', 'Unknown Item operation.');
  }
}

function undoRecord<T>(
  rows: readonly T[], change: { before: T | null; after: T | null },
  key: (row: T) => string, restore: (row: T) => T,
) {
  const ref = change.after ?? change.before;
  const current = ref === null ? null : rows.find(row => key(row) === key(ref)) ?? null;
  if (canonical(current) !== canonical(change.after)) fail('undo_conflict', 'A later operation changed this record.', 409);
  return { before: current, after: change.before === null ? null : restore(change.before) };
}

export function planItemUndo(snapshot: ItemSnapshot, original: readonly ItemDelta[], context: ItemTransitionContext): readonly ItemDelta[] {
  const stamp = { revision: context.revision, updated_at: context.now };
  const changes = original.map((change): ItemDelta => {
    switch (change.table) {
      case 'items': return { table: 'items', ...undoRecord(snapshot.items, change, keyOf.items, row => ({
        ...row, ...stamp, provenance: { ...row.provenance, updated_by: context.actor },
      })) };
      case 'posts': return { table: 'posts', ...undoRecord(snapshot.posts, change, keyOf.posts, row => ({ ...row, revision: context.revision })) };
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
  const rows = orderedActions({ actions: snapshot.items }).filter(row => perspective.type === null || row.type === perspective.type)
    .map(row => ({ ...row, is_deferred: isDeferred(row) }));
  const refs = catalog(snapshot);
  if (perspective.definition.definition_version === 2)
    return evaluatePerspectiveQuery(refs, rows, perspective.definition.query);
  const filter = perspective.definition.filter;
  validateFilter(refs, filter);
  const descendants = (root: string | null | undefined, nodes: readonly { id: string; parent_id: string | null }[]) => {
    if (!root) return new Set<string>();
    const found = new Set([root]);
    if (filter.include_descendants) for (const parent of found)
      for (const node of nodes) if (node.parent_id === parent) found.add(node.id);
    return found;
  };
  const projects = descendants(filter.project_id, refs.projects);
  const tags = descendants(filter.tag_id, refs.tags);
  const tagged = new Set(snapshot.assignments.filter(row => tags.has(row.tag_id)).map(row => row.item_id));
  return rows.filter(row =>
    (filter.statuses === undefined || filter.statuses.includes(row.status))
    && (filter.is_deferred === undefined || filter.is_deferred === row.is_deferred)
    && (filter.flagged === undefined || filter.flagged === row.flagged)
    && (filter.project_id === undefined || (row.project_id === null ? filter.project_id === null : projects.has(row.project_id)))
    && (filter.tag_id === undefined || tagged.has(row.id)));
}
