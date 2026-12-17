import type {Item, ItemPerspective, ItemTagAssignment, Tag} from '../../data/types';
import {orderItemsForView} from '../../domain/order';
import {listScopes} from '../../domain/operations';
import type {UiActionRow, UiProjectRow, UiSnapshot, UiTagRow} from './types';

/** One consistent Item read: Items, Tags, assignments and Views that share a revision. */
/** Item wire types, re-exported so effect adapters depend on the model rather than on the data layer. */
export type {Item, ItemPerspective, ItemTagAssignment, Tag} from '../../data/types';

export type ItemRead = Readonly<{
  revision: number;
  items: readonly Item[];
  tags: readonly Tag[];
  assignments: readonly ItemTagAssignment[];
  perspectives: readonly ItemPerspective[];
}>;

type Labelled = Readonly<{id: string; parent_id: string | null}> & ({readonly title: string} | {readonly name: string});

/** A row's own label: projects are titled Items, tags are named records. */
function labelOf(row: Labelled): string {
  return 'title' in row ? row.title : row.name;
}

/** Slash-joined ancestor labels, root first. Unknown or cyclic parents end the chain. */
export function pathOf(rows: readonly Labelled[], id: string): string | null {
  const byId = new Map(rows.map(row => [row.id, row]));
  if (!byId.has(id)) return null;
  const parts: string[] = [];
  const seen = new Set<string>();
  for (let node = byId.get(id); node && !seen.has(node.id); node = node.parent_id ? byId.get(node.parent_id) : undefined) {
    seen.add(node.id);
    parts.unshift(labelOf(node));
  }
  return parts.join('/');
}

/**
 * The widget's rows, derived from one Item read. Items are the only records: actions and projects are
 * typed partitions of the same Item rows, and only the derived display fields are added here.
 */
/** Projects always carry a rank; a missing one is a broken Item record, not a value to invent. */
function projectRank(item: Item): number {
  if (item.project_order === null) throw new Error('A project record has no rank.');
  return item.project_order;
}

export function projectItemSnapshot(read: ItemRead, now: string, result: UiSnapshot['result'] = undefined): UiSnapshot {
  const ordered = orderItemsForView(read.items);
  const byId = new Map(read.items.map(item => [item.id, item]));
  const tagsOf = new Map<string, {id: string; name: string; path: string | null}[]>();
  for (const row of read.assignments) {
    const tag = read.tags.find(candidate => candidate.id === row.tag_id);
    if (!tag) continue;
    const list = tagsOf.get(row.item_id) ?? [];
    list.push({id: tag.id, name: tag.name, path: pathOf(read.tags, tag.id)});
    tagsOf.set(row.item_id, list);
  }
  const projects = read.items.filter(item => item.type === 'project');
  const actions: UiActionRow[] = [];
  const projectRows: UiProjectRow[] = [];
  for (const item of ordered) {
    if (item.type === 'project') {
      projectRows.push({...item, project_order: projectRank(item), path: pathOf(projects, item.id)});
      continue;
    }
    // A row is deferred when it or one of its ancestors is deferred beyond now.
    const reasons: {id: string; title: string; until: string; ancestor: boolean}[] = [];
    for (let node: Item | undefined = item, depth = 0; node && depth < 1000; depth++) {
      if (node.defer_until && node.defer_until > now) reasons.push({id: node.id, title: node.title, until: node.defer_until, ancestor: node.id !== item.id});
      node = node.parent_id ? byId.get(node.parent_id) : undefined;
    }
    const view = item.status === 'dropped' ? 'cancelled' : item.status === 'completed' ? 'completed' : reasons.length ? 'deferred' : 'normal';
    actions.push({
      ...item,
      is_deferred: reasons.length > 0,
      view,
      defer_reasons: reasons,
      project_path: item.project_id ? pathOf(projects, item.project_id) : null,
      tags: (tagsOf.get(item.id) ?? []).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    });
  }
  const tags: UiTagRow[] = read.tags.map(tag => ({...tag, path: pathOf(read.tags, tag.id)}));
  return {
    revision: read.revision,
    actions,
    projects: projectRows,
    tags,
    assignments: read.assignments,
    perspectives: read.perspectives,
    list_scopes: listScopes(actions),
    result,
    retrieved_at: now,
  };
}
