import type { Item } from '../data/types';

type Placed = Readonly<{ id: string; parent_id: string | null; project_id: string | null }>;

export function orderByContainment<T extends Placed>(items: readonly T[], rank: (item: T) => number) {
  const siblings = new Map<string | null, T[]>();
  const present = new Set(items.map(item => item.id));
  for (const item of items) {
    const parent = item.parent_id !== null && present.has(item.parent_id) ? item.parent_id : null;
    const peers = siblings.get(parent) ?? [];
    peers.push(item);
    siblings.set(parent, peers);
  }
  const compareId = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;
  const compareRank = (a: T, b: T) => rank(a) - rank(b) || compareId(a.id, b.id);
  const roots = siblings.get(null) ?? [];
  roots.sort((a, b) => compareId(a.project_id ?? '', b.project_id ?? '') || compareRank(a, b));
  const pending = roots.reverse();
  const ordered: T[] = [];
  while (pending.length) {
    const item = pending.pop()!;
    ordered.push(item);
    const children = siblings.get(item.id);
    if (children) {
      children.sort(compareRank);
      for (let index = children.length - 1; index >= 0; index--) pending.push(children[index]);
    }
  }
  return ordered;
}

export function itemViewRank(item: Item) {
  return item.type === 'project' ? item.project_order : item.order;
}

export function orderItemsForView<T extends Item>(items: readonly T[]) {
  return orderByContainment(items, itemViewRank);
}
