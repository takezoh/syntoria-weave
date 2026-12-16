type Placed = Readonly<{ id: string; parent_id: string | null; project_id: string | null }>;

export function orderByContainment<T extends Placed>(items: readonly T[], rank: (item: T) => number) {
  const siblings = new Map<string | null, T[]>();
  for (const item of items) {
    const peers = siblings.get(item.parent_id) ?? [];
    peers.push(item);
    siblings.set(item.parent_id, peers);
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
